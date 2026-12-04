import assert from 'node:assert/strict'
import { mock } from 'node:test'
import {
    awsFormRequest,
    awsRequest,
    isThrottled,
    RateLimit,
    retryNetwork,
    throttleDelayMs,
} from '../lib/aws/lite.js'
import { taggedFunctions } from '../lib/aws/services/tagging.js'
import { context, stubAws } from './lib/aws.js'

describe('throttling', () => {
    it('does not take a real client error for a throttle', async () => {
        assert.deepStrictEqual(
            await Promise.all([
                isThrottled(
                    Response.json(
                        { __type: 'com.amazonaws.dynamodb.v20120810#ResourceNotFoundException' },
                        { status: 400 },
                    ),
                ),
                isThrottled(Response.json({ Error: { Code: 'NoSuchEntity' } }, { status: 400 })),
                isThrottled(new Response('<Code>MalformedPolicyDocument</Code>', { status: 400 })),
                isThrottled(new Response('not json', { status: 400 })),
                isThrottled(Response.json({}, { status: 400 })),
                isThrottled(Response.json({ __type: 'ThrottlingException' }, { status: 500 })),
                isThrottled(Response.json({}, { status: 200 })),
            ]),
            [false, false, false, false, false, false, false],
        )
    })

    it('knows the throttle of the Tagging API', async () => {
        assert.deepStrictEqual(
            await isThrottled(
                Response.json(
                    { __type: 'ThrottledException', Message: 'Rate exceeded' },
                    { status: 400 },
                ),
            ),
            true,
        )
    })

    it('knows the throttles of Lambda, IAM, EventBridge and DynamoDB', async () => {
        assert.deepStrictEqual(
            await Promise.all([
                isThrottled(
                    Response.json({ Type: 'User', message: 'Rate exceeded' }, { status: 429 }),
                ),
                isThrottled(
                    Response.json(
                        { Error: { Code: 'Throttling', Message: 'Rate exceeded', Type: 'Sender' } },
                        { status: 400 },
                    ),
                ),
                isThrottled(
                    new Response(
                        '<ErrorResponse><Error><Type>Sender</Type><Code>Throttling</Code><Message>Rate exceeded</Message></Error></ErrorResponse>',
                        { status: 400 },
                    ),
                ),
                isThrottled(
                    Response.json(
                        { __type: 'ThrottlingException', message: 'Rate exceeded' },
                        { status: 400 },
                    ),
                ),
                ...[
                    'com.amazonaws.dynamodb.v20120810#ThrottlingException',
                    'com.amazonaws.dynamodb.v20120810#RequestLimitExceeded',
                    'com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException',
                ].map(type => isThrottled(Response.json({ __type: type }, { status: 400 }))),
            ]),
            [true, true, true, true, true, true, true],
        )
    })

    it('waits up to a ceiling that doubles from half a second to 16 seconds', () => {
        assert.deepStrictEqual(
            [0, 1, 2, 3, 4, 5, 6, 7].map(retries => throttleDelayMs(retries, undefined, 1)),
            [500, 1000, 2000, 4000, 8000, 16_000, 16_000, 16_000],
        )
        assert.deepStrictEqual(
            [0, 7].map(retries => throttleDelayMs(retries, undefined, 0.5)),
            [250, 8000],
        )
    })

    it('waits at least as long as Retry-After asks, up to 16 seconds', () => {
        assert.deepStrictEqual(
            [
                throttleDelayMs(0, '3', 1),
                throttleDelayMs(5, '3', 1),
                throttleDelayMs(0, '600', 0),
                throttleDelayMs(0, 'x', 0),
            ],
            [3000, 16_000, 16_000, 0],
        )
    })

    it('retries what IAM and EventBridge throttle with a 400, and what Lambda throttles with a 429', async () => {
        mock.method(Math, 'random', () => 0)
        const throttles = [
            Response.json(
                { Error: { Code: 'Throttling', Message: 'Rate exceeded' } },
                { status: 400 },
            ),
            Response.json({ __type: 'ThrottlingException' }, { status: 400 }),
            Response.json({ message: 'CallerRateLimitExceeded' }, { status: 429 }),
        ]
        const stub = stubAws(call => throttles[stub.calls.indexOf(call)] ?? { Ok: true })
        try {
            const response = await awsFormRequest(
                context,
                'POST',
                'iam',
                '/',
                new URLSearchParams({ Action: 'GetRole' }),
            )

            assert.deepStrictEqual(
                { status: response.status, body: await response.json(), calls: stub.calls.length },
                { status: 200, body: { Ok: true }, calls: 4 },
            )
        } finally {
            stub.restore()
            mock.restoreAll()
        }
    })

    it('answers a real client error at once, with its body', async () => {
        const stub = stubAws(() =>
            Response.json({ __type: 'ValidationException', message: 'bad' }, { status: 400 }),
        )
        try {
            const response = await awsRequest(
                context,
                'POST',
                'events',
                '/',
                {},
                'AWSEvents.PutRule',
            )

            assert.deepStrictEqual(
                { status: response.status, body: await response.json(), calls: stub.calls.length },
                { status: 400, body: { __type: 'ValidationException', message: 'bad' }, calls: 1 },
            )
        } finally {
            stub.restore()
        }
    })

    it('gives up after eight retries and answers the last throttle', async () => {
        mock.method(Math, 'random', () => 0)
        const stub = stubAws(() =>
            Response.json(
                { __type: 'ThrottlingException', message: 'Rate exceeded' },
                { status: 400 },
            ),
        )
        try {
            const response = await awsRequest(
                context,
                'POST',
                'events',
                '/',
                {},
                'AWSEvents.PutRule',
            )

            assert.deepStrictEqual(
                { status: response.status, body: await response.json(), calls: stub.calls.length },
                {
                    status: 400,
                    body: { __type: 'ThrottlingException', message: 'Rate exceeded' },
                    calls: 9,
                },
            )
        } finally {
            stub.restore()
            mock.restoreAll()
        }
    })
})

function timedOut() {
    return new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    })
}

describe('network errors', () => {
    it('are not taken for an AWS error, which is not retried', async () => {
        const waits: number[] = []
        let tries = 0
        await assert.rejects(
            retryNetwork(
                context.log,
                () => {
                    ++tries
                    return Promise.reject(new Error('Error reading function x'))
                },
                ms => {
                    waits.push(ms)
                    return Promise.resolve()
                },
            ),
            { message: 'Error reading function x' },
        )
        assert.deepStrictEqual({ tries, waits }, { tries: 1, waits: [] })
    })

    it('are retried for each socket failure undici reports', async () => {
        const failures = [
            timedOut(),
            new TypeError('fetch failed', {
                cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
            }),
            Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
            new Error('socket hang up'),
        ]
        const waits: number[] = []
        let tries = 0
        const read = await retryNetwork(
            context.log,
            () => {
                const failure = failures[tries++]
                return failure ? Promise.reject(failure) : Promise.resolve('read')
            },
            ms => {
                waits.push(ms)
                return Promise.resolve()
            },
        )

        assert.deepStrictEqual({ read, waits }, { read: 'read', waits: [1000, 2000, 4000, 8000] })
    })

    it('are retried when the connection could not be made', async () => {
        const failures = ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ENOTFOUND'].map(code =>
            Object.assign(new Error(`connect ${code}`), { code }),
        )
        let tries = 0
        const read = await retryNetwork(
            context.log,
            () => {
                const failure = failures[tries++]
                return failure ? Promise.reject(failure) : Promise.resolve('read')
            },
            () => Promise.resolve(),
        )

        assert.deepStrictEqual({ read, tries }, { read: 'read', tries: 4 })
    })

    it('give up after five tries, 1, 2, 4 and 8 s apart, with the last error', async () => {
        const waits: number[] = []
        let tries = 0
        const last = timedOut()
        await assert.rejects(
            retryNetwork(
                context.log,
                () => {
                    ++tries
                    return Promise.reject(tries === 5 ? last : timedOut())
                },
                ms => {
                    waits.push(ms)
                    return Promise.resolve()
                },
            ),
            error => error === last,
        )
        assert.deepStrictEqual({ tries, waits }, { tries: 5, waits: [1000, 2000, 4000, 8000] })
    })

    it('on a tag query are ridden out: ETIMEDOUT, an answer cut off half way, then the answer', async () => {
        let tries = 0
        const stub = stubAws(() => {
            if (++tries === 1) {
                throw timedOut()
            }
            if (tries === 2) {
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode('{"ResourceTag'))
                            controller.error(
                                new TypeError('terminated', { cause: timedOut().cause }),
                            )
                        },
                    }),
                )
            }
            return {
                ResourceTagMappingList: [
                    {
                        ResourceARN: 'arn:aws:lambda:eu-north-1:123456789012:function:w1-crew-get',
                        Tags: [{ Key: 'service', Value: 'crew' }],
                    },
                ],
            }
        })
        try {
            assert.deepStrictEqual(await taggedFunctions(context, 'w1', ['crew']), [
                {
                    name: 'w1-crew-get',
                    arn: 'arn:aws:lambda:eu-north-1:123456789012:function:w1-crew-get',
                    tags: { service: 'crew' },
                },
            ])
            assert.deepStrictEqual(stub.calls.length, 3)
        } finally {
            stub.restore()
        }
    }).timeout(8000)
})

describe('a rate limit', () => {
    it('lets two of 25 reads that come together go at once and the rest one every 125 ms', async () => {
        let nowMs = 0
        const waits: number[] = []
        const limit = new RateLimit(
            8,
            2,
            () => nowMs,
            ms => {
                waits.push(ms)
                return Promise.resolve()
            },
        )

        await Promise.all(Array.from({ length: 25 }, () => limit.take()))
        nowMs = 2875
        await limit.take()
        nowMs = 10_000
        await Promise.all(Array.from({ length: 9 }, () => limit.take()))

        assert.deepStrictEqual(waits, [
            ...Array.from({ length: 23 }, (_, ix) => (ix + 1) * 125),
            125,
            ...Array.from({ length: 7 }, (_, ix) => (ix + 1) * 125),
        ])
    })

    it('is taken by every attempt of a request, the retries of a throttled one included', async () => {
        mock.method(Math, 'random', () => 0)
        const stub = stubAws(call =>
            stub.calls.indexOf(call) < 2
                ? Response.json({ message: 'CallerRateLimitExceeded' }, { status: 429 })
                : { Ok: true },
        )
        let takes = 0
        try {
            const response = await awsRequest(
                {
                    ...context,
                    rateLimit: {
                        take: () => {
                            ++takes
                            return Promise.resolve()
                        },
                    },
                },
                'GET',
                'lambda',
                '/2015-03-31/functions/w1-rentals-get/configuration',
            )

            assert.deepStrictEqual(
                { status: response.status, calls: stub.calls.length, takes },
                { status: 200, calls: 3, takes: 3 },
            )
        } finally {
            stub.restore()
            mock.restoreAll()
        }
    })
})
