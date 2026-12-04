import { jsonResponse } from '@riddance/fetch'
import { type Context, awsRequest, retry, retryNetwork, withGrant } from '../lite.js'

export type TaggedFunction = { name: string; arn: string; tags: { [key: string]: string } }

// The Tagging API takes at most 20 values for one key in a filter.
const tagValuesMax = 20

/**
The functions tagged `environment=<environment>`, and, when `services` is given, `service=` one
of them, from the tags createLambda writes. Lambda's ListFunctions has no filter and lists every
function of the account (93 s for 8,208 functions on dev); this answers in about a second. A
function without the tags is not in the answer, so an untagged function is nobody's here.
*/
export async function taggedFunctions(
    context: Context,
    environment: string,
    services?: string[],
): Promise<TaggedFunction[]> {
    if (services === undefined) {
        return await tagQuery(context, [{ Key: 'environment', Values: [environment] }])
    }
    const chunks = Array.from({ length: Math.ceil(services.length / tagValuesMax) }, (_, ix) =>
        services.slice(ix * tagValuesMax, ix * tagValuesMax + tagValuesMax),
    )
    const answers = await Promise.all(
        chunks.map(chunk =>
            tagQuery(context, [
                { Key: 'environment', Values: [environment] },
                { Key: 'service', Values: chunk },
            ]),
        ),
    )
    return answers.flat()
}

async function tagQuery(context: Context, tagFilters: { Key: string; Values: string[] }[]) {
    const functions: TaggedFunction[] = []
    for (let token = ''; ;) {
        const page = await withGrant('tag:GetResources', () =>
            retryNetwork(context.log, () =>
                jsonResponse<{
                    PaginationToken?: string
                    ResourceTagMappingList?: {
                        ResourceARN: string
                        Tags?: { Key: string; Value: string }[]
                    }[]
                }>(
                    retry(
                        context.log,
                        () =>
                            awsRequest(
                                context,
                                'POST',
                                'tagging',
                                '/',
                                {
                                    ResourceTypeFilters: ['lambda:function'],
                                    TagFilters: tagFilters,
                                    ResourcesPerPage: 100,
                                    ...(token && { PaginationToken: token }),
                                },
                                'ResourceGroupsTaggingAPI_20170126.GetResources',
                                'application/x-amz-json-1.1',
                            ),
                        r => (r.status >= 500 ? 5 : undefined),
                    ),
                    'Error finding tagged functions',
                ),
            ),
        )
        functions.push(
            ...(page.ResourceTagMappingList ?? []).map(({ ResourceARN: arn, Tags: tags }) => ({
                name: functionNameOf(arn),
                arn,
                tags: Object.fromEntries((tags ?? []).map(({ Key, Value }) => [Key, Value])),
            })),
        )
        if (!page.PaginationToken) {
            return functions
        }
        token = page.PaginationToken
    }
}

function functionNameOf(arn: string) {
    const name = /^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:function:([^:]+)$/u.exec(arn)?.[1]
    if (name === undefined) {
        throw new Error(`Unexpected function ARN from the Tagging API: ${arn}`)
    }
    return name
}
