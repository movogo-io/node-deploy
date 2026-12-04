import { type Context, allSettledOrThrow, awsJson } from './lite.js'
import { getApis } from './services/api-gateway.js'
import {
    type AwsFunction,
    type AwsFunctionLite,
    getFunctions,
    listAccountFunctions,
    listFunctions,
    listedOwnFunctions,
    serviceEnvironments,
} from './services/lambda.js'

export class Resolver {
    readonly #context
    readonly #ownNames
    readonly #endpointCache: { [prefix: string]: Promise<{ [apiName: string]: string }> }
    readonly #ownFunctions: { [name: string]: Promise<AwsFunctionLite[]> }
    #accountFunctions?: Promise<AwsFunction[]>

    /**
    `ownNames` gives the names of the deploying service's entrypoints, the omitted too: its own
    functions are read by those names as well as by their tags.
    */
    constructor(context: Context, ownNames: () => Promise<string[]>) {
        this.#context = context
        this.#ownNames = ownNames
        this.#endpointCache = {}
        this.#ownFunctions = {}
    }

    /**
    The deploying service's own functions, read once for the deploy's state and for the values
    `$PRIVATE_KEY`, `$RANDOM` and `$ASK` keep: by name as well as by tag, so that a function the
    Tagging API does not list yet, or an untagged one named for an entrypoint, keeps its secrets.
    */
    ownFunctions(prefix: string, service: string): Promise<AwsFunctionLite[]> {
        const key = `${prefix}-${service}`
        const read = this.#ownFunctions[key] ?? this.#readOwnFunctions(prefix, service)
        this.#ownFunctions[key] = read
        return read
    }

    /**
    The variables of the own functions read by name and tag, merged; a key they disagree on is
    left out, so that the glue falls back to the listing for it.
    */
    async getOwnEnvironment(prefix: string, service: string) {
        return agreed(await this.ownFunctions(prefix, service))
    }

    /**
    The environment of each sibling of `services`, from one tag query and two of its functions: a
    key both hold with the same value. A key one lacks or they disagree on is left out, so that
    the glue falls back to the listing for it and decides as 0.6.3 did; so is every key of a
    sibling one of whose two is gone, or that has no tagged function. Unlike 0.6.3, `rentals`
    takes nothing here from `rentals-v2`; a key that falls back to the listing still matches by
    name prefix, as 0.6.3 did.
    */
    async getEnvironments(
        prefix: string,
        services: string[],
    ): Promise<{ [service: string]: { [key: string]: string } }> {
        const functions = await serviceEnvironments(this.#context, prefix, services)
        return Object.fromEntries(
            services.map(service => [
                service,
                common(functions.filter(fn => fn.service === service)),
            ]),
        )
    }

    async getListedEnvironments(
        prefix: string,
        services: string[],
    ): Promise<{ [service: string]: { [key: string]: string } }> {
        const account = await this.#listAccount()
        return Object.fromEntries(
            services.map(service => [
                service,
                Object.fromEntries(
                    listFunctions(account, prefix, service).flatMap(fn => Object.entries(fn.env)),
                ),
            ]),
        )
    }

    /**
    The own functions sync compares the reflection against, once `settled`, the glue's environment,
    has decided whether the deploy lists the account: the ones read by name and tag, and, when it
    did, the ones listedOwnFunctions adds, with 0.6.3's "left alone" reports. A deploy that made no
    listing makes none here.
    */
    async settledOwnFunctions(
        prefix: string,
        service: string,
        settled: Promise<unknown>,
    ): Promise<AwsFunctionLite[]> {
        const [read] = await allSettledOrThrow([this.ownFunctions(prefix, service), settled])
        if (this.#accountFunctions === undefined) {
            return read
        }
        return [
            ...read,
            ...(await listedOwnFunctions(
                this.#context,
                await this.#accountFunctions,
                prefix,
                service,
                await this.#ownNames(),
                read,
            )),
        ]
    }

    async getParameters(names: string[]) {
        const chunks = Array.from({ length: Math.ceil(names.length / 10) }, (_, ix) =>
            names.slice(ix * 10, ix * 10 + 10),
        )
        const answers = await Promise.all(
            chunks.map(chunk =>
                awsJson<{
                    Parameters?: { Name: string; Type: string; Value: string; Version: number }[]
                }>(
                    this.#context,
                    'ssm',
                    'GetParameters',
                    { Names: chunk, WithDecryption: true },
                    { names: chunk },
                ),
            ),
        )
        return answers
            .flatMap(({ Parameters }) => Parameters ?? [])
            .filter(({ Type, Value }) => Type === 'SecureString' && Value !== '')
            .map(({ Name, Value, Version }) => ({ name: Name, value: Value, version: Version }))
    }

    async getBaseUrl(prefix: string, service: string) {
        const cached = await (this.#endpointCache[prefix] ??= getServiceApis(this.#context, prefix))
        const name = `${prefix}-${service}`
        return cached[name]
    }

    #listAccount() {
        this.#accountFunctions ??= listAccountFunctions(this.#context)
        return this.#accountFunctions
    }

    async #readOwnFunctions(prefix: string, service: string) {
        return await getFunctions(this.#context, prefix, service, await this.#ownNames())
    }
}

function common(functions: { env: { [key: string]: string } }[]) {
    const [first, ...rest] = functions
    return Object.fromEntries(
        Object.entries(first?.env ?? {}).filter(([key, value]) =>
            rest.every(fn => Object.hasOwn(fn.env, key) && fn.env[key] === value),
        ),
    )
}

function agreed(functions: { env: { [key: string]: string } }[]) {
    const merged: { [key: string]: string } = {}
    const disagreeing = new Set<string>()
    for (const [key, value] of functions.flatMap(fn => Object.entries(fn.env))) {
        if (Object.hasOwn(merged, key) && merged[key] !== value) {
            disagreeing.add(key)
        }
        merged[key] = value
    }
    return Object.fromEntries(Object.entries(merged).filter(([key]) => !disagreeing.has(key)))
}

async function getServiceApis(context: Context, prefix: string) {
    const serviceApis: { [name: string]: string } = {}
    for await (const api of getApis(context, prefix)) {
        serviceApis[api.name] = `${api.apiEndpoint}/`
    }
    return serviceApis
}
