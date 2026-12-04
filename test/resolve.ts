import assert from 'node:assert/strict'
import { compare } from '../lib/aws/diff.js'
import { Resolver } from '../lib/aws/resolve.js'
import { getFunctions } from '../lib/aws/services/lambda.js'
import { resolveEnv } from '../lib/glue.js'
import { context, recording, stubAws } from './lib/aws.js'

const arn = (name: string) => `arn:aws:lambda:eu-north-1:123456789012:function:${name}`
const tagsPath = (name: string) => `/2017-03-31/tags/${encodeURIComponent(arn(name))}`

describe('own functions', () => {
    it('are the reflected ones that exist and the tagged ones, so the unreflected tagged are surplus once their tags confirm it', async () => {
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return {
                    ResourceTagMappingList: [
                        {
                            ResourceARN: arn('w1-rentals-create'),
                            Tags: [
                                { Key: 'environment', Value: 'w1' },
                                { Key: 'service', Value: 'rentals' },
                            ],
                        },
                        {
                            ResourceARN: arn('w1-rentals-removed'),
                            Tags: [
                                { Key: 'environment', Value: 'w1' },
                                { Key: 'service', Value: 'rentals' },
                            ],
                        },
                        {
                            ResourceARN: arn('w1-rentals-re-tagged'),
                            Tags: [
                                { Key: 'environment', Value: 'w1' },
                                { Key: 'service', Value: 'rentals' },
                            ],
                        },
                    ],
                    PaginationToken: '',
                }
            }
            if (path === tagsPath('w1-rentals-removed')) {
                return { Tags: { environment: 'w1', service: 'rentals' } }
            }
            if (path === tagsPath('w1-rentals-re-tagged')) {
                return { Tags: { environment: 'w1', service: 'rentals-v2' } }
            }
            const name = /^\/2015-03-31\/functions\/([^/]+)\/configuration$/u.exec(path)?.[1]
            if (name === 'w1-rentals-get') {
                return Response.json(
                    { Type: 'User', Message: 'Function not found' },
                    { status: 404 },
                )
            }
            return { FunctionName: name, FunctionArn: arn(name ?? ''), CodeSize: 10 }
        })
        try {
            const own = await getFunctions(context, 'w1', 'rentals', ['create', 'get'])
            const { missing, surplus, existing } = compare(
                [{ name: 'create' }, { name: 'get' }],
                own,
            )

            assert.deepStrictEqual(
                {
                    missing: missing.map(fn => fn.name),
                    surplus: surplus.map(fn => fn.name),
                    existing: existing.map(fn => fn.name),
                },
                { missing: ['get'], surplus: ['removed'], existing: ['create'] },
            )
            assert.deepStrictEqual(
                aws.calls.map(call => `${call.method} ${call.service} ${call.action ?? call.path}`),
                [
                    'POST tagging GetResources',
                    `GET lambda ${tagsPath('w1-rentals-removed')}`,
                    `GET lambda ${tagsPath('w1-rentals-re-tagged')}`,
                    'GET lambda /2015-03-31/functions/w1-rentals-create/configuration',
                    'GET lambda /2015-03-31/functions/w1-rentals-get/configuration',
                    'GET lambda /2015-03-31/functions/w1-rentals-removed/configuration',
                ],
            )
            assert.deepStrictEqual(aws.calls[0]?.parameters, {
                ResourceTypeFilters: ['lambda:function'],
                TagFilters: [
                    { Key: 'environment', Values: ['w1'] },
                    { Key: 'service', Values: ['rentals'] },
                ],
                ResourcesPerPage: 100,
            })
        } finally {
            aws.restore()
        }
    })

    it('leave alone, with a warning, a function tagged for the service under another name', async () => {
        const { lines, context: logged } = recording()
        const aws = stubAws(({ service }) =>
            service === 'tagging'
                ? {
                      ResourceTagMappingList: [
                          {
                              ResourceARN: arn('w1-by-hand'),
                              Tags: [
                                  { Key: 'environment', Value: 'w1' },
                                  { Key: 'service', Value: 'rentals' },
                              ],
                          },
                      ],
                  }
                : Response.json({}, { status: 404 }),
        )
        try {
            assert.deepStrictEqual(await getFunctions(logged, 'w1', 'rentals', ['create']), [])
            assert.deepStrictEqual(lines, [
                'left alone: w1-by-hand is tagged service=rentals environment=w1 but not named w1-rentals-*; delete or re-tag it by hand',
            ])
        } finally {
            aws.restore()
        }
    })

    it('are read through every page of the tag query', async () => {
        const aws = stubAws(({ service, path, parameters }) => {
            if (service === 'tagging') {
                return {
                    ResourceTagMappingList: [
                        {
                            ResourceARN: arn(
                                parameters.PaginationToken === 'second'
                                    ? 'w1-rentals-b'
                                    : 'w1-rentals-a',
                            ),
                            Tags: [],
                        },
                    ],
                    PaginationToken: parameters.PaginationToken === 'second' ? '' : 'second',
                }
            }
            return path.startsWith('/2017-03-31/tags/')
                ? { Tags: { service: 'rentals', environment: 'w1' } }
                : Response.json({}, { status: 404 })
        })
        try {
            await getFunctions(context, 'w1', 'rentals', [])

            assert.deepStrictEqual(
                aws.calls.map(call => call.path),
                [
                    '/',
                    '/',
                    tagsPath('w1-rentals-a'),
                    tagsPath('w1-rentals-b'),
                    '/2015-03-31/functions/w1-rentals-a/configuration',
                    '/2015-03-31/functions/w1-rentals-b/configuration',
                ],
            )
            assert.deepStrictEqual(aws.calls[1]?.parameters.PaginationToken, 'second')
        } finally {
            aws.restore()
        }
    })
})

describe('sibling environments', () => {
    const tagged = {
        ResourceTagMappingList: [
            {
                ResourceARN: arn('w1-customers-get'),
                Tags: [
                    { Key: 'environment', Value: 'w1' },
                    { Key: 'service', Value: 'customers' },
                ],
            },
            {
                ResourceARN: arn('w1-pricing-quote'),
                Tags: [
                    { Key: 'environment', Value: 'w1' },
                    { Key: 'service', Value: 'pricing' },
                ],
            },
            {
                ResourceARN: arn('w1-pricing-sweep'),
                Tags: [
                    { Key: 'environment', Value: 'w1' },
                    { Key: 'service', Value: 'pricing' },
                ],
            },
            {
                ResourceARN: arn('w1-pricing-tally'),
                Tags: [
                    { Key: 'environment', Value: 'w1' },
                    { Key: 'service', Value: 'pricing' },
                ],
            },
            {
                ResourceARN: arn('w1-by-hand'),
                Tags: [
                    { Key: 'environment', Value: 'w1' },
                    { Key: 'service', Value: 'pricing' },
                ],
            },
        ],
    }
    const environments: { [name: string]: { [key: string]: string } } = {
        'w1-customers-get': { API_KEY: 'customers-key' },
        'w1-pricing-quote': { PRIVATE_KEY: 'pricing-key', SWEEP: 'off', QUOTE: 'on' },
        'w1-pricing-sweep': { PRIVATE_KEY: 'pricing-key', SWEEP: 'on' },
        'w1-pricing-tally': { PRIVATE_KEY: 'pricing-key', SWEEP: 'on', QUOTE: 'on' },
    }
    const answer = ({ service, path }: { service: string; path: string }) => {
        if (service === 'tagging') {
            return tagged
        }
        if (path === '/2015-03-31/functions/') {
            // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
            return { Functions: [], NextMarker: null }
        }
        const name = /^\/2015-03-31\/functions\/([^/]+)\/configuration$/u.exec(path)?.[1] ?? ''
        return { FunctionName: name, Environment: { Variables: environments[name] } }
    }

    it('come from one tag query and two functions of each sibling, keeping the keys both hold alike; a sibling with one function read once, one without empty, a misnamed function unread', async () => {
        const aws = stubAws(answer)
        try {
            assert.deepStrictEqual(
                await new Resolver(context, () => Promise.resolve([])).getEnvironments('w1', [
                    'customers',
                    'pricing',
                    'absent',
                ]),
                {
                    customers: { API_KEY: 'customers-key' },
                    pricing: { PRIVATE_KEY: 'pricing-key' },
                    absent: {},
                },
            )
            assert.deepStrictEqual(
                aws.calls.map(call => `${call.service} ${call.action ?? call.path}`),
                [
                    'tagging GetResources',
                    'lambda /2015-03-31/functions/w1-customers-get/configuration',
                    'lambda /2015-03-31/functions/w1-pricing-quote/configuration',
                    'lambda /2015-03-31/functions/w1-pricing-sweep/configuration',
                ],
            )
            assert.deepStrictEqual(aws.calls[0]?.parameters.TagFilters, [
                { Key: 'environment', Values: ['w1'] },
                { Key: 'service', Values: ['customers', 'pricing', 'absent'] },
            ])
        } finally {
            aws.restore()
        }
    })

    it('ask nothing when the glue references no sibling', async () => {
        const aws = stubAws(answer)
        try {
            assert.deepStrictEqual(
                await new Resolver(context, () => Promise.resolve([])).getEnvironments('w1', []),
                {},
            )
            assert.deepStrictEqual(aws.calls, [])
        } finally {
            aws.restore()
        }
    })

    it('ask for at most 20 siblings in one query', async () => {
        const aws = stubAws(() => ({ ResourceTagMappingList: [] }))
        const siblings = Array.from({ length: 21 }, (_, ix) => `s${ix}`)
        try {
            await new Resolver(context, () => Promise.resolve([])).getEnvironments('w1', siblings)

            assert.deepStrictEqual(
                aws.calls.map(call => call.parameters.TagFilters),
                [
                    [
                        { Key: 'environment', Values: ['w1'] },
                        { Key: 'service', Values: siblings.slice(0, 20) },
                    ],
                    [
                        { Key: 'environment', Values: ['w1'] },
                        { Key: 'service', Values: ['s20'] },
                    ],
                ],
            )
        } finally {
            aws.restore()
        }
    })
})

// Tagged and readable: w1-customers-get. Listed only: w1-pricing-new, just created, and
// w1-rentals-renamed, a handler of rentals the code has renamed since, untagged.
function listedAnswer({
    service,
    path,
    parameters,
}: {
    service: string
    path: string
    parameters: { [key: string]: unknown }
}) {
    if (service === 'tagging') {
        return {
            ResourceTagMappingList: JSON.stringify(parameters.TagFilters).includes('"customers"')
                ? [
                      {
                          ResourceARN: arn('w1-customers-get'),
                          Tags: [
                              { Key: 'environment', Value: 'w1' },
                              { Key: 'service', Value: 'customers' },
                          ],
                      },
                  ]
                : [],
        }
    }
    if (path === '/2015-03-31/functions/w1-customers-get/configuration') {
        return {
            FunctionName: 'w1-customers-get',
            Environment: { Variables: { API_KEY: 'customers-key' } },
        }
    }
    if (path === '/2015-03-31/functions/') {
        return {
            Functions: [
                {
                    FunctionName: 'w1-pricing-new',
                    FunctionArn: arn('w1-pricing-new'),
                    Environment: { Variables: { API_KEY: 'pricing-key' } },
                },
                {
                    FunctionName: 'w1-rentals-renamed',
                    FunctionArn: arn('w1-rentals-renamed'),
                    Environment: { Variables: { SIGNING: 'kept-key' } },
                },
            ],
            // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
            NextMarker: null,
        }
    }
    if (path.startsWith('/2017-03-31/tags/')) {
        return { Tags: {} }
    }
    return Response.json({ Type: 'User' }, { status: 404 })
}

function pricingFunction(name: string, variables: { [key: string]: string }) {
    return {
        FunctionName: `w1-pricing-${name}`,
        FunctionArn: arn(`w1-pricing-${name}`),
        Environment: { Variables: variables },
    }
}

function configuration(name: string, signing: string) {
    return {
        FunctionName: `w1-rentals-${name}`,
        FunctionArn: arn(`w1-rentals-${name}`),
        Environment: { Variables: { SIGNING: signing } },
    }
}

function listings(calls: { path: string }[]) {
    return calls.filter(call => call.path === '/2015-03-31/functions/').length
}

describe('the listing of the account', () => {
    const glue = {
        file: 'glue.test.json',
        services: {},
        slotParametersFrom: undefined,
        accountId: '123456789012',
        warn: () => undefined,
    }
    it('is not made when every value is found by name or by tag, nor for the warning', async () => {
        const aws = stubAws(listedAnswer)
        const { lines, context: logged } = recording()
        try {
            const resolver = new Resolver(logged, () => Promise.resolve(['get']))
            assert.deepStrictEqual(
                await resolveEnv(
                    { KEY: '$SAME_AS(customers,API_KEY)' },
                    {},
                    'w1',
                    'rentals',
                    resolver,
                    glue,
                ),
                { KEY: 'customers-key' },
            )
            const own = await resolver.settledOwnFunctions('w1', 'rentals', Promise.resolve())

            assert.deepStrictEqual(
                { own: own.map(fn => fn.name), listings: listings(aws.calls), lines },
                { own: [], listings: 0, lines: [] },
            )
        } finally {
            aws.restore()
        }
    })

    it('finds a sibling the tag query does not list yet', async () => {
        const aws = stubAws(listedAnswer)
        try {
            assert.deepStrictEqual(
                await resolveEnv(
                    { KEY: '$SAME_AS(pricing,API_KEY)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve([])),
                    glue,
                ),
                { KEY: 'pricing-key' },
            )
            assert.deepStrictEqual(listings(aws.calls), 1)
        } finally {
            aws.restore()
        }
    })

    it('is made once before a sibling is called not deployed', async () => {
        const aws = stubAws(listedAnswer)
        try {
            await assert.rejects(
                resolveEnv(
                    { A: '$SAME_AS(absent,API_KEY)', B: '$SAME_AS(gone,API_KEY)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve([])),
                    glue,
                ),
                { message: 'Variable API_KEY for absent not found. Has it been deployed?' },
            )
            assert.deepStrictEqual(listings(aws.calls), 1)
        } finally {
            aws.restore()
        }
    })

    it('keeps the generated value of a renamed handler, and then warns of it as 0.6.3 did', async () => {
        const aws = stubAws(listedAnswer)
        const { lines, context: logged } = recording()
        try {
            const resolver = new Resolver(logged, () => Promise.resolve(['get']))
            assert.deepStrictEqual(
                await resolveEnv(
                    { SIGNING: '$PRIVATE_KEY(prime256v1)' },
                    {},
                    'w1',
                    'rentals',
                    resolver,
                    glue,
                ),
                { SIGNING: 'kept-key' },
            )
            const own = await resolver.settledOwnFunctions('w1', 'rentals', Promise.resolve())

            assert.deepStrictEqual(
                { own: own.map(fn => fn.name), listings: listings(aws.calls), lines },
                {
                    own: [],
                    listings: 1,
                    lines: [
                        'left alone: w1-rentals-renamed is not tagged service=rentals environment=w1 (tags: {}); delete or re-tag it by hand if it is a leftover of this service',
                    ],
                },
            )
        } finally {
            aws.restore()
        }
    })

    it('is made for a value of its own that the glue reads back from a deployed function', async () => {
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return { ResourceTagMappingList: [] }
            }
            if (path === '/2015-03-31/functions/w1-rentals-get/configuration') {
                return {
                    FunctionName: 'w1-rentals-get',
                    FunctionArn: arn('w1-rentals-get'),
                    Environment: { Variables: { A: 'kept-a' } },
                }
            }
            if (path === '/2015-03-31/functions/') {
                return {
                    Functions: [
                        {
                            FunctionName: 'w1-rentals-get',
                            FunctionArn: arn('w1-rentals-get'),
                            Environment: { Variables: { A: 'kept-a' } },
                        },
                        {
                            FunctionName: 'w1-rentals-renamed',
                            FunctionArn: arn('w1-rentals-renamed'),
                            Environment: { Variables: { C: 'listed-c' } },
                        },
                    ],
                    // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
                    NextMarker: null,
                }
            }
            return Response.json({ Type: 'User' }, { status: 404 })
        })
        try {
            assert.deepStrictEqual(
                await resolveEnv(
                    { A: '$RANDOM(256)', B: '$SAME_AS(rentals,C)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve(['get'])),
                    glue,
                ),
                { A: 'kept-a', B: 'listed-c' },
            )
            assert.deepStrictEqual(listings(aws.calls), 1)
        } finally {
            aws.restore()
        }
    })

    it('is made for a sibling value its two functions read do not both hold alike, and decides it as 0.6.3 did', async () => {
        const functions = [
            pricingFunction('quote', { API_KEY: 'one', TOKEN: 'same' }),
            pricingFunction('sweep', { TOKEN: 'same' }),
            pricingFunction('tally', { API_KEY: 'two', TOKEN: 'same' }),
        ]
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return {
                    ResourceTagMappingList: functions.map(f => ({
                        ResourceARN: f.FunctionArn,
                        Tags: [
                            { Key: 'environment', Value: 'w1' },
                            { Key: 'service', Value: 'pricing' },
                        ],
                    })),
                }
            }
            if (path === '/2015-03-31/functions/') {
                // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
                return { Functions: functions, NextMarker: null }
            }
            const found = functions.find(
                f => path === `/2015-03-31/functions/${f.FunctionName}/configuration`,
            )
            return found ?? Response.json({ Type: 'User' }, { status: 404 })
        })
        try {
            const resolver = new Resolver(context, () => Promise.resolve([]))
            assert.deepStrictEqual(
                await resolveEnv(
                    { TOKEN: '$SAME_AS(pricing,TOKEN)' },
                    {},
                    'w1',
                    'rentals',
                    resolver,
                    glue,
                ),
                { TOKEN: 'same' },
            )
            assert.deepStrictEqual(listings(aws.calls), 0)
            assert.deepStrictEqual(
                await resolveEnv(
                    { KEY: '$SAME_AS(pricing,API_KEY)' },
                    {},
                    'w1',
                    'rentals',
                    resolver,
                    glue,
                ),
                { KEY: 'two' },
            )
            assert.deepStrictEqual(
                {
                    listings: listings(aws.calls),
                    reads: aws.calls.filter(call => call.path.endsWith('/configuration')).length,
                },
                { listings: 1, reads: 4 },
            )
        } finally {
            aws.restore()
        }
    })

    it('is made for a sibling one of whose two functions read is gone, and decides as 0.6.3 did', async () => {
        const functions = [
            pricingFunction('quote', { API_KEY: 'one' }),
            pricingFunction('sweep', { API_KEY: 'two' }),
        ]
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return {
                    ResourceTagMappingList: functions.map(f => ({
                        ResourceARN: f.FunctionArn,
                        Tags: [
                            { Key: 'environment', Value: 'w1' },
                            { Key: 'service', Value: 'pricing' },
                        ],
                    })),
                }
            }
            if (path === '/2015-03-31/functions/') {
                // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
                return { Functions: functions, NextMarker: null }
            }
            if (path === '/2015-03-31/functions/w1-pricing-quote/configuration') {
                return functions[0]
            }
            return Response.json({ Type: 'User' }, { status: 404 })
        })
        try {
            assert.deepStrictEqual(
                await resolveEnv(
                    { KEY: '$SAME_AS(pricing,API_KEY)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve([])),
                    glue,
                ),
                { KEY: 'two' },
            )
            assert.deepStrictEqual(listings(aws.calls), 1)
        } finally {
            aws.restore()
        }
    })

    it('takes from the listing only the keys it was made for', async () => {
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return { ResourceTagMappingList: [] }
            }
            if (path === '/2015-03-31/functions/w1-rentals-get/configuration') {
                return {
                    FunctionName: 'w1-rentals-get',
                    FunctionArn: arn('w1-rentals-get'),
                    Environment: { Variables: { A: 'read-a' } },
                }
            }
            if (path === '/2015-03-31/functions/') {
                return {
                    Functions: [
                        {
                            FunctionName: 'w1-rentals-get',
                            FunctionArn: arn('w1-rentals-get'),
                            Environment: { Variables: { A: 'read-a' } },
                        },
                        {
                            FunctionName: 'w1-rentals-v2-get',
                            FunctionArn: arn('w1-rentals-v2-get'),
                            Environment: { Variables: { A: 'v2-a', B: 'v2-b' } },
                        },
                    ],
                    // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
                    NextMarker: null,
                }
            }
            return Response.json({ Type: 'User' }, { status: 404 })
        })
        try {
            assert.deepStrictEqual(
                await resolveEnv(
                    { A: '$RANDOM(256)', B: '$RANDOM(256)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve(['get'])),
                    glue,
                ),
                { A: 'read-a', B: 'v2-b' },
            )
            assert.deepStrictEqual(listings(aws.calls), 1)
        } finally {
            aws.restore()
        }
    })

    it('is made when the functions read disagree on a value, and then decides it as 0.6.3 did', async () => {
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return { ResourceTagMappingList: [] }
            }
            if (path === '/2015-03-31/functions/w1-rentals-create/configuration') {
                return configuration('create', 'one')
            }
            if (path === '/2015-03-31/functions/w1-rentals-get/configuration') {
                return configuration('get', 'two')
            }
            if (path === '/2015-03-31/functions/') {
                return {
                    Functions: [configuration('get', 'two'), configuration('create', 'one')],
                    // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
                    NextMarker: null,
                }
            }
            return Response.json({ Type: 'User' }, { status: 404 })
        })
        try {
            assert.deepStrictEqual(
                await resolveEnv(
                    { SIGNING: '$PRIVATE_KEY(prime256v1)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve(['create', 'get'])),
                    glue,
                ),
                { SIGNING: 'one' },
            )
            assert.deepStrictEqual(listings(aws.calls), 1)
        } finally {
            aws.restore()
        }
    })

    it('makes a function tagged for the service that the tag query does not list yet its own', async () => {
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return { ResourceTagMappingList: [] }
            }
            if (path === '/2015-03-31/functions/') {
                return {
                    Functions: [
                        {
                            FunctionName: 'w1-rentals-stale',
                            FunctionArn: arn('w1-rentals-stale'),
                            Environment: { Variables: { SIGNING: 'kept-key' } },
                        },
                    ],
                    // eslint-disable-next-line unicorn/no-null -- as the API ends a listing
                    NextMarker: null,
                }
            }
            if (path.startsWith('/2017-03-31/tags/')) {
                return { Tags: { service: 'rentals', environment: 'w1' } }
            }
            return Response.json({ Type: 'User' }, { status: 404 })
        })
        const { lines, context: logged } = recording()
        try {
            const resolver = new Resolver(logged, () => Promise.resolve(['get']))
            const env = resolveEnv(
                { SIGNING: '$PRIVATE_KEY(prime256v1)' },
                {},
                'w1',
                'rentals',
                resolver,
                glue,
            )
            const own = await resolver.settledOwnFunctions('w1', 'rentals', env)

            assert.deepStrictEqual(
                {
                    env: await env,
                    own: own.map(fn => fn.name),
                    listings: listings(aws.calls),
                    lines,
                },
                { env: { SIGNING: 'kept-key' }, own: ['stale'], listings: 1, lines: [] },
            )
        } finally {
            aws.restore()
        }
    })
})

describe('the own environment', () => {
    it('is read by name, so an existing function the tag query does not list keeps its generated values', async () => {
        const aws = stubAws(({ service, path }) => {
            if (service === 'tagging') {
                return { ResourceTagMappingList: [] }
            }
            if (path === '/2015-03-31/functions/w1-rentals-create/configuration') {
                return {
                    FunctionName: 'w1-rentals-create',
                    Environment: { Variables: { SIGNING: 'kept-key', TOKEN: 'kept-token' } },
                }
            }
            return Response.json({ Type: 'User' }, { status: 404 })
        })
        try {
            assert.deepStrictEqual(
                await resolveEnv(
                    { SIGNING: '$PRIVATE_KEY(prime256v1)', TOKEN: '$RANDOM(128)' },
                    {},
                    'w1',
                    'rentals',
                    new Resolver(context, () => Promise.resolve(['create', 'get'])),
                    {
                        file: 'glue.test.json',
                        services: {},
                        slotParametersFrom: undefined,
                        accountId: '123456789012',
                        warn: () => undefined,
                    },
                ),
                { SIGNING: 'kept-key', TOKEN: 'kept-token' },
            )
        } finally {
            aws.restore()
        }
    })

    it('is read once, for the glue and for the deploy alike', async () => {
        const aws = stubAws(({ service }) =>
            service === 'tagging'
                ? { ResourceTagMappingList: [] }
                : Response.json({ Type: 'User' }, { status: 404 }),
        )
        try {
            const resolver = new Resolver(context, () => Promise.resolve(['create']))
            await Promise.all([
                resolver.getOwnEnvironment('w1', 'rentals'),
                resolver.ownFunctions('w1', 'rentals'),
            ])

            assert.deepStrictEqual(
                aws.calls.map(call => call.action ?? call.path),
                ['GetResources', '/2015-03-31/functions/w1-rentals-create/configuration'],
            )
        } finally {
            aws.restore()
        }
    })
})

describe('reads of one function each', () => {
    const realFetch = fetch

    afterEach(() => {
        // eslint-disable-next-line unicorn/no-global-object-property-assignment -- undoes the stub
        globalThis.fetch = realFetch
    })

    it('overlap, never more than ten at once, at most eight started a second', async () => {
        let inFlight = 0
        let inFlightMax = 0
        // eslint-disable-next-line unicorn/no-global-object-property-assignment -- the stub is the point
        globalThis.fetch = async input => {
            const url = new URL(input instanceof Request ? input.url : input)
            if (url.hostname.startsWith('tagging.')) {
                return Response.json({ ResourceTagMappingList: [] })
            }
            inFlightMax = Math.max(inFlightMax, ++inFlight)
            await new Promise(resolve => {
                setTimeout(resolve, 1500)
            })
            --inFlight
            const name = url.pathname.split('/', 4)[3] ?? ''
            return Response.json({ FunctionName: name, FunctionArn: arn(name) })
        }
        const names = Array.from({ length: 25 }, (_, ix) => `f${String(ix).padStart(2, '0')}`)

        const own = await getFunctions(context, 'w1', 'rentals', names)

        assert.deepStrictEqual(
            { inFlightMax, names: own.map(fn => fn.name) },
            { inFlightMax: 10, names },
        )
    }).timeout(20_000)
})

describe('a missing grant', () => {
    it('of tag:GetResources names the action', async () => {
        const aws = stubAws(() =>
            Response.json(
                { __type: 'AccessDeniedException', Message: 'not authorized' },
                { status: 400 },
            ),
        )
        try {
            await assert.rejects(
                new Resolver(context, () => Promise.resolve([])).getEnvironments('w1', ['pricing']),
                {
                    message:
                        'tag:GetResources was refused: grant it to the deploying identity, as "Upgrading from 0.6.3" in the README of @movogo-io/deploy says.',
                },
            )
        } finally {
            aws.restore()
        }
    })

    it('of lambda:GetFunctionConfiguration names the action', async () => {
        const aws = stubAws(({ service }) =>
            service === 'tagging'
                ? { ResourceTagMappingList: [] }
                : Response.json(
                      {
                          Type: 'User',
                          Message:
                              'User: arn:aws:iam::123456789012:user/deployer is not authorized to perform: lambda:GetFunctionConfiguration',
                      },
                      { status: 403 },
                  ),
        )
        try {
            await assert.rejects(
                new Resolver(context, () => Promise.resolve(['get'])).ownFunctions('w1', 'rentals'),
                {
                    message:
                        'lambda:GetFunctionConfiguration was refused: grant it to the deploying identity, as "Upgrading from 0.6.3" in the README of @movogo-io/deploy says.',
                },
            )
        } finally {
            aws.restore()
        }
    })

    it('is not what another 403 is, such as an expired token', async () => {
        const aws = stubAws(({ service }) =>
            service === 'tagging'
                ? { ResourceTagMappingList: [] }
                : Response.json(
                      { message: 'The security token included in the request is expired' },
                      { status: 403, headers: { 'x-amzn-errortype': 'ExpiredTokenException' } },
                  ),
        )
        try {
            await assert.rejects(
                new Resolver(context, () => Promise.resolve(['get'])).ownFunctions('w1', 'rentals'),
                { message: 'Error reading function w1-rentals-get' },
            )
        } finally {
            aws.restore()
        }
    })
})
