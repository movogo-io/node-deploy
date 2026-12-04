import { jsonResponse, okResponse } from '@riddance/fetch'
import { PackageJsonConfiguration, Reflection, resolveCpu } from '@movogo-io/host/reflect'
import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { compare } from '../diff.js'
import {
    type Context,
    allSettledOrThrow,
    awsRequest,
    isNotFound,
    RateLimit,
    retry,
    retryConflict,
    retryNetwork,
    withGrant,
    withoutBody,
} from '../lite.js'
import type { Layers } from './layers.js'
import { taggedFunctions } from './tagging.js'

const environmentBytesMax = 4096

/**
Lambda holds 4 KB of environment for a function, and its refusal of more can quote the variables
back. So the size is settled here, before anything is written, and only the size is said.
*/
export function checkEnvironmentSize(service: string, environment: { [key: string]: string }) {
    const bytes = Buffer.byteLength(JSON.stringify(environment), 'utf-8')
    if (environmentBytesMax < bytes) {
        throw new Error(
            `The environment of ${service} is ${bytes} bytes; a function holds ${environmentBytesMax} at most. Nothing was changed.`,
        )
    }
}

export async function syncLambda(
    context: Context,
    prefix: string,
    currentFunctions: AwsFunctionLite[],
    reflection: Reflection,
    environment: { [key: string]: string },
    role: string,
    code: { [name: string]: { fileName: string; code: string } },
    layers: Layers,
) {
    const zipped = Object.fromEntries(
        await Promise.all(
            Object.entries(code).map(
                async ([name, c]) => [name, await zip(c.fileName, c.code)] as const,
            ),
        ),
    )

    const functions = [...reflection.http, ...reflection.events, ...reflection.timers]
    const { missing, surplus, existing } = compare(functions, currentFunctions)
    const created = await mapBounded(missing, fn =>
        createLambda(
            context,
            prefix,
            fn.name,
            reflection.name,
            reflection.revision,
            role,
            fn,
            environment,
            layers[fn.name] ?? [],
            zipped[fn.name],
        ),
    )
    await mapBounded(surplus, fn => deleteLambda(context, prefix, reflection.name, fn.name))
    await mapBounded(existing, awsFn =>
        updateLambda(
            context,
            prefix,
            awsFn.name,
            reflection.name,
            role,
            functions.find(fn => fn.name === awsFn.name),
            awsFn,
            environment,
            layers[awsFn.name] ?? [],
            zipped[awsFn.name],
        ),
    )

    return [...currentFunctions.map(fn => ({ id: fn.id, name: fn.name })), ...created]
}

// The Lambda control plane throttles a caller at a low shared rate: a deploy of 64 functions that
// updated them all at once failed on it.
const functionRequestsInFlightMax = 8
// Reads of one function each (GetFunctionConfiguration, GetFunction): a service of 147 functions
// read one at a time costs a deploy most of the 90 s the account listing did.
export const functionReadsInFlightMax = 10
// Lambda answers reads of one function faster than about 10 a second with CallerRateLimitExceeded
// (700 throttled retries for 147 functions on dev); one bucket for every caller in the process,
// taken by every attempt, a throttled one's retries included.
const functionReadsPerSecond = 8
const functionReadsBurst = 2
const functionReads = new RateLimit(functionReadsPerSecond, functionReadsBurst)

function limited(context: Context): Context {
    return { ...context, rateLimit: functionReads }
}

async function mapBounded<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
    inFlightMax = functionRequestsInFlightMax,
) {
    const results: R[] = []
    const queue = items.entries()
    const failure = new AbortController()
    await allSettledOrThrow(
        Array.from({ length: Math.min(inFlightMax, items.length) }, async () => {
            for (const [ix, item] of queue) {
                if (failure.signal.aborted) {
                    return
                }
                try {
                    results[ix] = await fn(item)
                } catch (e) {
                    failure.abort()
                    throw e
                }
            }
        }),
    )
    return results
}

async function zip(fileName: string, code: string) {
    const buffer = await new JSZip()
        .file(fileName, code, {
            compression: 'DEFLATE',
            compressionOptions: { level: 9 },
            date: new Date(2022, 8, 1),
        })
        .generateAsync({ type: 'nodebuffer' })
    return {
        zipped: buffer.toString('base64'),
        size:
            buffer.length < 1024
                ? `${buffer.length} bytes`
                : `${Math.ceil(buffer.length / 102.4) / 10} KiB`,
        sha256: createHash('sha256').update(buffer).digest('base64'),
    }
}

type Architectures = ['arm64'] | ['x86_64']
export type AwsFunctionLite = {
    id: string
    name: string
    runtime: string
    memory: number
    timeout: number
    env: { [key: string]: string }
    cpus: Architectures
    layers: string[]
    hash: string
    size: string
}

export type AwsFunction = {
    Description: string
    TracingConfig: {
        Mode: 'PassThrough'
    }
    RevisionId: string
    LastModified: string
    FunctionArn: string
    FunctionName: string
    Runtime: 'nodejs18.x' | 'nodejs20.x' | 'nodejs22.x' | 'nodejs24.x'
    Version: '$LATEST'
    PackageType: 'Zip'
    MemorySize: number
    Timeout: number
    Handler: 'index.handler'
    CodeSha256: string
    Role: string
    SigningProfileVersionArn: null
    MasterArn: null
    CodeSize: number
    State: null
    StateReason: null
    Environment?: {
        Variables?: { [key: string]: string } | null
        Error?: { ErrorCode: string; Message: string } | null
    }
    EphemeralStorage: {
        Size: number
    }
    StateReasonCode: null
    LastUpdateStatusReasonCode: null
    Architectures: Architectures
    Layers?: { Arn: string; CodeSize: number }[]
}

/**
The service's own functions, for sync to compare the reflection against: compare() deletes
whatever is returned here but not reflected. A function is ours when its whole name is one the
service reflects, whatever its tags, or when the tags createLambda wrote name this service and
environment; the tagged ones the service no longer reflects are its surplus. One tag query finds
the tagged, so a sibling's `staging-rentals-v2-*` under `staging-rentals-` is never a candidate,
and no listing of the account is made. The deploy principal needs `tag:GetResources` and
`lambda:GetFunctionConfiguration`.
*/
export async function getFunctions(
    context: Context,
    prefix: string,
    service: string,
    reflectedNames: string[],
): Promise<AwsFunctionLite[]> {
    const fnPrefix = `${prefix}-${service}-`
    const names = new Map(
        reflectedNames.map(name => [`${fnPrefix}${name}`.toLowerCase(), `${fnPrefix}${name}`]),
    )
    const surplus: { name: string; arn: string }[] = []
    for (const { name, arn } of await taggedFunctions(context, prefix, [service])) {
        if (!name.toLowerCase().startsWith(fnPrefix.toLowerCase())) {
            context.log.warn(
                `left alone: ${name} is tagged service=${service} environment=${prefix} but not named ${fnPrefix}*; delete or re-tag it by hand`,
            )
            continue
        }
        if (!names.has(name.toLowerCase())) {
            surplus.push({ name, arn })
        }
    }
    // The Tagging API answers from an index that may lag a re-tag: a function about to be deleted
    // as surplus is deleted only if its own tags still say it is ours.
    const confirmed = await mapBounded(
        surplus,
        async ({ name, arn }) => {
            const tags = await findFunctionTags(context, { FunctionName: name, FunctionArn: arn })
            return tags?.service === service && tags.environment === prefix ? name : undefined
        },
        functionReadsInFlightMax,
    )
    for (const name of confirmed) {
        if (name !== undefined) {
            names.set(name.toLowerCase(), name)
        }
    }
    const found = await mapBounded(
        names
            .values()
            .toArray()
            .toSorted((a, b) => a.localeCompare(b)),
        name => getFunctionConfiguration(context, name),
        functionReadsInFlightMax,
    )
    return found.flatMap(fn => (fn ? [asLite(fn, fnPrefix)] : []))
}

/**
The environments of the first two functions, by name, tagged for each of `services` on the stage
and named `<stage>-<service>-…` for it, for reading a sibling's variables through the glue
(`$SAME_AS`, `$PUBLIC_KEY`): two reads per sibling, not one per function, since 20 siblings can
have a thousand. A service none of whose functions is tagged has none here, nor one a picked
function of which is gone. A tagged function under another name is left out, so unlike 0.6.3's
prefix match `rentals` never reads `rentals-v2`'s.
*/
const siblingReadsMax = 2

export async function serviceEnvironments(
    context: Context,
    prefix: string,
    services: string[],
): Promise<{ name: string; service: string; env: { [key: string]: string } }[]> {
    if (services.length === 0) {
        return []
    }
    const tagged = (await taggedFunctions(context, prefix, services))
        .filter(({ name, tags }) =>
            name.toLowerCase().startsWith(`${prefix}-${tags.service ?? ''}-`.toLowerCase()),
        )
        // By code unit, so that the two picked do not depend on the host's locale.
        .toSorted((a, b) => Number(a.name > b.name) - Number(a.name < b.name))
    const read = Object.values(Object.groupBy(tagged, fn => fn.tags.service ?? '')).flatMap(
        fns => fns?.slice(0, siblingReadsMax) ?? [],
    )
    const found = await mapBounded(
        read,
        async ({ name, tags }) => {
            const fn = await getFunctionConfiguration(context, name)
            return { name, service: tags.service ?? '', env: fn && environmentOf(fn) }
        },
        functionReadsInFlightMax,
    )
    // A picked function gone since the tag query means the sibling is being deployed, when its
    // functions disagree: none of its answers is used, and the listing decides.
    const deploying = new Set(found.filter(fn => fn.env === undefined).map(fn => fn.service))
    return found.flatMap(({ name, service, env }) =>
        env === undefined || deploying.has(service) ? [] : [{ name, service, env }],
    )
}

/**
Every function whose name starts with `${prefix}-${service}-`, from a listing of the account, in
its order: the environment a deploy reads, as 0.6.3 read it, when the functions read by name or
tag do not hold a value or disagree on one. It is a prefix match, so `staging-rentals-` also lists
`staging-rentals-v2-*`: nothing may be created, updated or deleted from this list.
*/
export function listFunctions(
    accountFunctions: AwsFunction[],
    prefix: string,
    service: string,
): AwsFunctionLite[] {
    const fnPrefix = `${prefix}-${service}-`.toLowerCase()
    return withPrefix(accountFunctions, fnPrefix).map(fn => asLite(fn, fnPrefix))
}

/**
The functions under the service's prefix in a listing of the account that 0.6.3 counted as its
own and the reads by name and tag did not return, a function the Tagging API does not list yet:
reflected, or tagged for this service and environment, so that sync deletes the surplus among them
as 0.6.3 did. The rest are reported as 0.6.3 reported them: a sibling's quietly, any other with a
warning, and never deleted or updated.
*/
export async function listedOwnFunctions(
    context: Context,
    accountFunctions: AwsFunction[],
    prefix: string,
    service: string,
    reflectedNames: string[],
    read: { name: string }[],
): Promise<AwsFunctionLite[]> {
    const fnPrefix = `${prefix}-${service}-`.toLowerCase()
    const readNames = new Set(read.map(fn => `${fnPrefix}${fn.name.toLowerCase()}`))
    const ours = await selectOwnFunctions(
        withPrefix(accountFunctions, fnPrefix).filter(
            fn => !readNames.has(fn.FunctionName.toLowerCase()),
        ),
        fnPrefix,
        reflectedNames,
        {
            service,
            environment: prefix,
            tagsOf: fn => getFunctionTags(context, fn),
            leftAlone: (fn, tags) => {
                if (typeof tags?.service === 'string' && tags.service !== service) {
                    context.log.trace(`left alone: ${fn.FunctionName} belongs to ${tags.service}`)
                    return
                }
                context.log.warn(
                    `left alone: ${fn.FunctionName} is not tagged service=${service} environment=${prefix} (tags: ${JSON.stringify(tags ?? {})}); delete or re-tag it by hand if it is a leftover of this service`,
                )
            },
        },
    )
    return ours.map(fn => asLite(fn, fnPrefix))
}

// The Lambda control plane throttles at a low shared rate; awsRequest retries a throttled read,
// and a failed one is retried here.
export async function getFunctionTags(
    context: Context,
    fn: { FunctionName: string; FunctionArn: string },
) {
    const { Tags } = await retryNetwork(context.log, () =>
        jsonResponse<{ Tags?: { [key: string]: string } }>(
            retry(
                context.log,
                () =>
                    awsRequest(
                        context,
                        'GET',
                        'lambda',
                        `/2017-03-31/tags/${encodeURIComponent(fn.FunctionArn)}`,
                    ),
                r => (r.status >= 500 ? 5 : undefined),
            ),
            'Error reading tags of function ' + fn.FunctionName,
        ),
    )
    return Tags
}

// Undefined when the function is gone.
async function findFunctionTags(
    context: Context,
    fn: { FunctionName: string; FunctionArn: string },
) {
    try {
        return await getFunctionTags(context, fn)
    } catch (e) {
        if (isNotFound(e)) {
            return undefined
        }
        throw e
    }
}

/**
Every function of the account. The API has no filter, and a listing takes 90 s and more on an
account with 8,000 functions, so a deploy makes one only as a fallback (see Resolver), and
`destroy` and the secret commands, which are rare, one each.
*/
export async function listAccountFunctions(context: Context) {
    const funcs: AwsFunction[] = []
    for (let marker = ''; ;) {
        const page = await retryNetwork(context.log, () =>
            jsonResponse<{
                Functions: AwsFunction[]
                NextMarker: string | null
            }>(
                awsRequest(limited(context), 'GET', 'lambda', `/2015-03-31/functions/?${marker}`),
                'Error listing functions',
            ),
        )
        funcs.push(...page.Functions)
        if (page.NextMarker === null) {
            return funcs
        }
        marker = `Marker=${encodeURIComponent(page.NextMarker)}`
    }
}

function withPrefix(functions: AwsFunction[], fnPrefix: string) {
    return functions.filter(fn => fn.FunctionName.toLowerCase().startsWith(fnPrefix))
}

// Undefined when there is no function of that name. Read through network errors and a failing
// control plane; awsRequest rides out a throttle, and functionReads keeps it rare.
async function getFunctionConfiguration(context: Context, name: string) {
    try {
        return await withGrant('lambda:GetFunctionConfiguration', () =>
            retryNetwork(context.log, () =>
                jsonResponse<AwsFunction>(
                    retry(
                        context.log,
                        () =>
                            awsRequest(
                                limited(context),
                                'GET',
                                'lambda',
                                `/2015-03-31/functions/${encodeURIComponent(name)}/configuration`,
                            ),
                        r => (r.status >= 500 ? 5 : undefined),
                    ),
                    'Error reading function ' + name,
                ),
            ),
        )
    } catch (e) {
        if (isNotFound(e)) {
            return undefined
        }
        throw e
    }
}

/**
The ownership decision, pure so it can be tested without AWS: a candidate is reflected (ours,
no lookup), tagged as this service in this environment (ours), or left alone (never deleted or
updated), with the tags it was judged by. `reflectedNames` are the names of the reflected
handlers, without the prefix. Tags are read one function at a time: the control plane throttles
at a low shared rate, and there is rarely more than one unreflected candidate.
*/
export async function selectOwnFunctions<T extends { FunctionName: string }>(
    candidates: T[],
    fnPrefix: string,
    reflectedNames: string[],
    owner: {
        service: string
        environment: string
        tagsOf: (fn: T) => Promise<{ [key: string]: string } | undefined>
        leftAlone: (fn: T, tags: { [key: string]: string } | undefined) => void
    },
): Promise<T[]> {
    const reflected = new Set(reflectedNames.map(name => `${fnPrefix}${name}`.toLowerCase()))
    const ours: T[] = []
    for (const fn of candidates) {
        if (reflected.has(fn.FunctionName.toLowerCase())) {
            ours.push(fn)
            continue
        }
        const tags = await owner.tagsOf(fn)
        if (tags?.service === owner.service && tags.environment === owner.environment) {
            ours.push(fn)
            continue
        }
        owner.leftAlone(fn, tags)
    }
    return ours
}

function asLite(fn: AwsFunction, fnPrefix: string): AwsFunctionLite {
    return {
        id: fn.FunctionArn,
        name: fn.FunctionName.slice(fnPrefix.length),
        runtime: fn.Runtime,
        memory: fn.MemorySize,
        timeout: fn.Timeout,
        env: environmentOf(fn),
        cpus: fn.Architectures,
        layers: fn.Layers?.map(layer => layer.Arn) ?? [],
        hash: fn.CodeSha256,
        size:
            fn.CodeSize < 1024
                ? `${fn.CodeSize} bytes`
                : `${Math.ceil(fn.CodeSize / 102.4) / 10} KiB`,
    }
}

// An environment AWS could not decrypt reads as no variables at all: taken as such, a deploy
// would generate new values over the ones the function holds, and a check would find nothing.
function environmentOf(fn: AwsFunction) {
    if (fn.Environment?.Error) {
        throw new Error(
            `Function ${fn.FunctionName}: environment unreadable (${fn.Environment.Error.ErrorCode})`,
        )
    }
    return fn.Environment?.Variables ?? {}
}

type Target = {
    config: {
        memory?: string
        compute?: string
        timeout?: number
    } & PackageJsonConfiguration
    method?: string
}

async function createLambda(
    context: Context,
    prefix: string,
    name: string,
    service: string,
    revision: string | undefined,
    role: string,
    target: Target,
    environment: { [key: string]: string },
    layers: string[],
    code?: { zipped: string; sha256: string; size: string },
) {
    if (!code) {
        throw new Error('No code')
    }
    context.log.trace(`creating lambda ${name} (${code.size})`)
    const response = await withoutBody(
        context.log,
        () =>
            awsRequest(context, 'POST', 'lambda', '/2015-03-31/functions', {
                FunctionName: `${prefix}-${service}-${name}`,
                Code: { ZipFile: code.zipped },
                PackageType: 'Zip',
                Architectures: lambdaArchitecture(target),
                ...lambdaConfig(target, role, environment, layers),
                Tags: {
                    framework: 'riddance',
                    environment: prefix,
                    service,
                    revision,
                },
            }),
        'Error creating lambda ' + name,
        status => (status === 400 ? 25 : 0),
    )
    const { FunctionArn: id } = (await response.json()) as { FunctionArn: string }
    return { name, id }
}

async function updateLambda(
    context: Context,
    prefix: string,
    name: string,
    service: string,
    role: string,
    target: Target | undefined,
    awsFn: AwsFunctionLite,
    environment: { [key: string]: string },
    layers: string[],
    code?: { zipped: string; sha256: string; size: string },
) {
    if (!code) {
        throw new Error('No code')
    }
    if (!target) {
        throw new Error('No config')
    }
    const functionName = `${prefix}-${service}-${name}`
    // A layer new to the function is attached before the code that imports from it, so a layer
    // Lambda refuses leaves the function running the code it had.
    if (layers.some(arn => !awsFn.layers.includes(arn))) {
        await updateConfig(context, name, functionName, role, target, awsFn, environment, layers)
        await updateCode(context, name, functionName, target, awsFn, code)
        return
    }
    await updateCode(context, name, functionName, target, awsFn, code)
    await updateConfig(context, name, functionName, role, target, awsFn, environment, layers)
}

async function updateCode(
    context: Context,
    name: string,
    functionName: string,
    target: Target,
    awsFn: AwsFunctionLite,
    code: { zipped: string; sha256: string; size: string },
) {
    const cpus = lambdaArchitecture(target)
    if (isDeepStrictEqual({ cpus, hash: code.sha256 }, { cpus: awsFn.cpus, hash: awsFn.hash })) {
        return
    }
    context.log.trace(`updating code for lambda ${name} (${awsFn.size} -> ${code.size})`)
    // Lambda answers 409 while a configuration update just made is still being applied.
    await retryConflict(() =>
        okResponse(
            awsRequest(context, 'PUT', 'lambda', `/2015-03-31/functions/${functionName}/code`, {
                ZipFile: code.zipped,
                Architectures: cpus,
            }),
            'Error updating code for lambda ' + name,
        ),
    )
}

async function updateConfig(
    context: Context,
    name: string,
    functionName: string,
    role: string,
    target: Target,
    awsFn: AwsFunctionLite,
    environment: { [key: string]: string },
    layers: string[],
) {
    const awsConfig = lambdaConfig(target, role, environment, layers)
    if (
        isDeepStrictEqual(
            {
                env: awsConfig.Environment.Variables,
                memory: awsConfig.MemorySize,
                timeout: awsConfig.Timeout,
                runtime: awsConfig.Runtime,
                layers: awsConfig.Layers,
            },
            {
                env: awsFn.env,
                memory: awsFn.memory,
                timeout: awsFn.timeout,
                runtime: awsFn.runtime,
                layers: awsFn.layers,
            },
        )
    ) {
        return
    }
    context.log.trace('updating config for lambda ' + name)
    await retryConflict(async () => {
        const response = await withoutBody(
            context.log,
            () =>
                awsRequest(
                    context,
                    'PUT',
                    'lambda',
                    `/2015-03-31/functions/${functionName}/configuration`,
                    awsConfig,
                ),
            'Error updating config for lambda ' + name,
        )
        await response.arrayBuffer()
    })
}

async function deleteLambda(context: Context, prefix: string, service: string, name: string) {
    context.log.trace('deleting lambda ' + name)
    await deleteFunction(context, `${prefix}-${service}-${name}`)
}

export async function deleteFunction(context: Context, fullName: string) {
    await okResponse(
        awsRequest(context, 'DELETE', 'lambda', `/2015-03-31/functions/${fullName}`),
        'Error deleting lambda ' + fullName,
    )
}

function lambdaConfig(
    target: Target,
    role: string,
    environment: { [key: string]: string },
    layers: string[],
) {
    return {
        Role: role,
        Runtime: getRuntime(target),
        Handler: 'index.handler',
        Timeout: target.config.timeout ?? 15,
        MemorySize: memorySize(target),
        TracingConfig: {
            Mode: 'PassThrough',
        },
        Environment: {
            Variables: environment,
        },
        // An empty list removes the layers a function had.
        Layers: layers,
    }
}

function getRuntime({ config }: Target) {
    switch (config.nodeVersion?.slice(0, 4)) {
        case '>=24':
            return 'nodejs24.x'
        case '>=22':
            return 'nodejs22.x'
        case '>=20':
            return 'nodejs20.x'
        case '>=18':
            return 'nodejs18.x'
        default:
            throw new Error(
                'Unsupported engine; please specify "node": ">=18", "node": ">=20", "node": ">=22", or "node": ">=24" as an engine in your package.json.',
            )
    }
}

export function memorySize({ config }: Pick<Target, 'config'>) {
    if (config.compute === 'high' || config.memory === 'high') {
        return 3008
    }
    if (config.compute || config.memory) {
        return 128
    }
    return 512
}

function lambdaArchitecture({ config, method }: Target) {
    switch (
        resolveCpu(
            config,
            config.compute === 'high' || (method === 'GET' && config.compute === undefined)
                ? ['x64', 'x32', 'arm64', 'arm']
                : ['arm64', 'arm', 'x64', 'x32'],
        )
    ) {
        case 'arm64':
        case 'arm':
            return ['arm64']
        case 'x64':
        case 'x32':
            return ['x86_64']
        default:
            throw new Error('Unsupported CPUs: ' + (config.cpus?.join(', ') ?? ''))
    }
}
