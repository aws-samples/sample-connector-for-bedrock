import { ChatRequest, ResponseData } from "../entity/chat_request"
import {
    BedrockRuntimeClient, BedrockRuntimeClientConfig, ConverseStreamCommand, ConverseCommand, ConverseCommandOutput, TokenUsage
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { HttpsProxyAgent } from 'https-proxy-agent';
import helper from "../util/helper";
// import config from "../config";
import WebResponse from "../util/response";
import AbstractProvider from "./abstract_provider";
import { LegacyUsage } from "./legacy_fee";
import AnthropicResponse from '../util/anthropic_response';
import { fetchPublicImage } from '../util/public_fetch';
import { assertInlineSources } from '../util/content_sources';

// Claude models that answer 400 when temperature or top_p is sent. Measured on Converse in us-east-1 on 2026-10-16:
// Opus 4.8, Opus 5.5, Sonnet 5.5 and Haiku 5.5 reject both, while Sonnet 4.6 and Haiku 4.5 accept them. Opus 4.x
// was already treated this way, and later generations are assumed to follow 5.5.
const SAMPLING_DEPRECATED = /claude-(?:opus-4|[a-z]+-(?:[5-9]|\d{2,}))/;

// Other models that answer 400 "This model doesn't support the temperature field." (and the same for topP) on
// Converse. Measured with Global inference profiles: OpenAI GPT-5.4, GPT-5.5, GPT-5.6 Sol/Terra/Luna, GPT-6
// Astra/Sol/Luna, GPT-6.1 Sol/Terra, GPT-6.2 Sol/Astra, and Moonshot AI Kimi K3 and K3.1. Every GPT release since 5.4
// has behaved the same, so GPT 5.x, 6.x and later are matched as a family. gpt-oss (which accepts both) and Kimi K2.x
// are not in this list.
const SAMPLING_REJECTED = /openai\.gpt-(?:5\.\d+|[6-9](?:\.\d+)?)(?:-|$)|moonshotai\.kimi-k3/;

// Models that answer 400 "Unknown parameter: 'thinking'" (GPT-6.2: "The provided request is not valid") when the
// Anthropic-style thinking field is sent: GPT-5.6, 6, 6.1 and 6.2, and later versions are matched too. GPT-5.4,
// GPT-5.5 and Kimi K3 accept the field. A thinking request (body field or think-budget header) is ignored for them.
const THINKING_REJECTED = /openai\.gpt-(?:5\.6|[6-9](?:\.\d+)?)-/;

// Whether the model rejects the Anthropic-style thinking field.
export function rejectsThinking(modelId: string): boolean {
    return THINKING_REJECTED.test(modelId);
}

// Removes temperature and topP from an inferenceConfig when the model rejects them. Returns whether it does.
export function stripDeprecatedSampling(modelId: string, inferenceConfig: any): boolean {
    const deprecated = SAMPLING_DEPRECATED.test(modelId) || SAMPLING_REJECTED.test(modelId);
    if (deprecated) {
        delete inferenceConfig.temperature;
        delete inferenceConfig.topP;
    }
    return deprecated;
}

// The token counts of a Converse usage. inputTokens leaves out the tokens read from and written to the prompt cache,
// which Converse reports apart and saveThread bills at their own prices.
export function converseUsageOf(usage?: TokenUsage): LegacyUsage {
    return {
        input_tokens: usage?.inputTokens ?? 0,
        output_tokens: usage?.outputTokens ?? 0,
        cache_read_tokens: usage?.cacheReadInputTokens ?? 0,
        cache_write_tokens: usage?.cacheWriteInputTokens ?? 0,
    };
}

// The usage of a non-stream call, for saveThread.
function syncUsageOf(apiResponse: ConverseCommandOutput): ResponseData {
    return {
        text: apiResponse.output.message?.content[0]?.text,
        ...converseUsageOf(apiResponse.usage),
        invocation_latency: 0,
        first_byte_latency: apiResponse.metrics.latencyMs
    };
}

// How many regions a retry can move between. selectRandomRegion accepts a comma-separated string or an array.
function regionCount(regions: any): number {
    if (typeof regions === 'string') {
        return regions.split(',').map((region) => region.trim()).filter(Boolean).length || 1;
    }
    return Array.isArray(regions) && regions.length > 0 ? regions.length : 1;
}

/**
* BedrockConverse Provider uses boto3-converse api to invoke LLM models and support function calling.
*/
export default class BedrockConverse extends AbstractProvider {

    client: BedrockRuntimeClient;
    chatMessageConverter: MessageConverter;
    modelId: string;
    maxRetry: number = 3;
    retryCount: number = 0;
    excludeAccessKeyId: any;
    currentAK: any;

    constructor() {
        super();
        this.chatMessageConverter = new MessageConverter();
    }

    /**
     * Get the base model ID for configuration checks
     * Uses baseModelId if available, otherwise falls back to modelId
     */
    getBaseModelId(): string {
        return this.modelData.config?.baseModelId || this.modelId;
    }


    async init() {
        this.modelId = this.modelData.config && this.modelData.config.modelId;
        if (!this.modelId) {
            throw new Error("You must specify the parameters 'modelId' in the backend model configuration.")
        }
        let regions: any = this.modelData.config && this.modelData.config.regions;

        // Support three authentication methods:
        // 1. bearerToken (AWS Bedrock API Key) - highest priority
        // 3. credentials array (traditional AKSK)

        let credentials = null;
        let bearerToken: string | undefined;
        if (this.modelData.config?.bearerToken) {
            // Use AWS Bedrock Bearer Token (API Key), scoped to this client. Do not put it in
            // process.env: every model and provider in the process shares it, and the SDK prefers
            // a token found there over the credentials a client was given.
            bearerToken = this.modelData.config.bearerToken;
            this.currentAK = 'bearer-token';
        } else {
            // Use credentials array (traditional AKSK). On retry, skip the key that just failed;
            // if that leaves none, reuse it rather than fall back to the host's credentials.
            const configured = this.modelData.config?.credentials;
            credentials = helper.selectCredentials(configured, this.excludeAccessKeyId)
                ?? helper.selectCredentials(configured, null);
            this.currentAK = credentials?.accessKeyId;
        }

        this.maxRetry = this.modelData.config?.maxRetries || 3;
        const region = helper.selectRandomRegion(regions);

        // Configure proxy for local debugging
        const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
        const clientConfig: BedrockRuntimeClientConfig = { region };

        if (bearerToken) {
            clientConfig.token = { token: bearerToken };
            // Without this the SDK tries SigV4 first, which always finds an identity (the default
            // chain), so the token would be ignored.
            clientConfig.authSchemePreference = ["httpBearerAuth"];
        } else if (credentials) {
            clientConfig.credentials = credentials;
            // Explicit AK/SK wins over an ambient AWS_BEARER_TOKEN_BEDROCK.
            clientConfig.authSchemePreference = ["sigv4"];
        }

        if (proxyUrl) {
            const agent = new HttpsProxyAgent(proxyUrl);
            clientConfig.requestHandler = new NodeHttpHandler({
                httpAgent: agent,
                httpsAgent: agent
            });
        }

        this.client = new BedrockRuntimeClient(clientConfig);
    }

    async complete(chatRequest: ChatRequest, session_id: string, ctx: any) {
        await this.init();
        const payload = await this.chatMessageConverter.toPayload(chatRequest, this.modelData.config);
        payload["modelId"] = this.modelId;
        ctx.status = 200;

        if (chatRequest.stream) {
            ctx.set({
                'Connection': 'keep-alive',
                'Cache-Control': 'no-cache',
                'Content-Type': 'text/event-stream',
            });
            await this.completeStream(ctx, payload, chatRequest, session_id);
        } else {
            ctx.set({
                'Content-Type': 'application/json',
            });
            const result = await this.completeSync(ctx, payload, chatRequest, session_id);

            ctx.body = result;
        }
    };

    async chat(chatRequest: ChatRequest, session_id: string, ctx: any) {
        await this.init();
        // console.log("--chatRequest-------------", JSON.stringify(chatRequest, null, 2));
        // console.log(ctx.headers)

        const headerThinkBudget = "think-budget" in ctx.headers && ctx.headers["think-budget"];
        if (headerThinkBudget && !isNaN(headerThinkBudget)) {
            const intBudget = ~~headerThinkBudget;
            if (intBudget > 0) {
                this.modelData.config.thinking = true;
                this.modelData.config.thinkBudget = intBudget;
            }
            // console.log(this.modelData.config)
        }

        const payload = await this.chatMessageConverter.toPayload(chatRequest, this.modelData.config);
        payload["modelId"] = this.modelId;
        // payload["modelId"] = this.modelId;
        // console.log("--payload-------------", JSON.stringify(payload, null, 2));
        ctx.status = 200;

        let response: ResponseData | undefined;
        // Bedrock's answer to a non-stream call. It is converted after the retry below, so that only the call itself
        // is retried.
        let apiResponse: ConverseCommandOutput | undefined;
        try {
            this.retryCount++;
            // console.log("retry times:", this.retryCount);
            if (chatRequest.stream) {
                ctx.set({
                    'Connection': 'keep-alive',
                    'Cache-Control': 'no-cache',
                    'Content-Type': 'text/event-stream'
                });
                response = await this.chatStream(ctx, payload, chatRequest);
            } else {
                ctx.set({
                    'Content-Type': 'application/json',
                });
                apiResponse = await this.chatSync(ctx, payload, chatRequest);
            }
            this.excludeAccessKeyId = null;
            this.retryCount = 0;
        } catch (err: any) {
            ctx.logger.error({
                message: err.message,
                name: err.name,
                code: err.code || err.Code,
                requestId: err.$metadata?.requestId,
                httpStatusCode: err.$metadata?.httpStatusCode,
                fault: err.$fault,
                retryCount: this.retryCount,
                currentKey: this.currentAK ? `${this.currentAK.substring(0, 8)}...` : null,
                modelId: this.modelId
            });

            // Bedrock rejected the request itself. Another key gets the same answer, so with a single region there
            // is nothing a retry could change. With several regions a retry is kept: a model id can be valid in
            // one region and not in another.
            if (err.name === 'ValidationException' && regionCount(this.modelData.config?.regions) <= 1) {
                this.excludeAccessKeyId = null;
                this.retryCount = 0;
                throw err;
            }
            this.excludeAccessKeyId = this.currentAK;
            if (this.retryCount <= this.maxRetry) {
                // The retry records its own call.
                await this.chat(chatRequest, session_id, ctx);
                return;
            } else {
                this.excludeAccessKeyId = null;
                this.retryCount = 0;
                // 保留原始错误信息，创建增强的错误对象
                const enhancedError: any = new Error(
                    `Maximum retry attempts (${this.maxRetry}) exceeded. Last error: ${err.message}`
                );
                // 复制原始错误的元数据
                enhancedError.$metadata = err.$metadata;
                enhancedError.$fault = err.$fault;
                enhancedError.$service = err.$service;
                enhancedError.code = err.code || err.Code;
                enhancedError.name = err.name || 'BedrockConverseError';
                enhancedError.originalError = {
                    message: err.message,
                    name: err.name,
                    code: err.code || err.Code
                };
                throw enhancedError;
            }
        }

        // Recorded outside the retry above, which is for Bedrock's errors only: Bedrock has answered by now, so a
        // failure to record must not call it again, nor keep the answer from the client.
        try {
            if (apiResponse) {
                response = syncUsageOf(apiResponse);
            }
            if (response) {
                await this.saveThread(ctx, session_id, chatRequest, response);
            }
        } catch (error) {
            ctx.logger.error({ message: 'bedrock-converse could not record the call', error: error instanceof Error ? error.message : String(error), modelId: this.modelId });
        }
        if (chatRequest.stream) {
            ctx.res.write("data: [DONE]\n\n")
            ctx.res.end();
        } else {
            ctx.body = this.chatSyncBody(apiResponse, chatRequest);
        }
    }

    async completeStream(ctx: any, input: any, chatRequest: ChatRequest, session_id: string) {
        let i = 0;
        // console.log("xxxxxxxxxxx ", chatRequest, JSON.stringify(input, null, 2));
        const command = new ConverseStreamCommand(input);
        const response = await this.client.send(command);

        if (response.stream) {
            let responseText = "";
            for await (const item of response.stream) {
                if (item.contentBlockDelta) {
                    responseText += item.contentBlockDelta.delta.text;
                    ctx.res.write("data: " + WebResponse.wrap2(0, chatRequest.model, item.contentBlockDelta.delta.text, null) + "\n\n");
                }
                if (item.metadata) {
                    // console.log("resp----", responseText);
                    const first_byte_latency = item.metadata.metrics.latencyMs;
                    const response: ResponseData = {
                        text: responseText,
                        ...converseUsageOf(item.metadata.usage),
                        invocation_latency: 0,
                        first_byte_latency
                    }

                    await this.saveThread(ctx, session_id, chatRequest, response);
                }
            }
        } else {
            throw new Error("No response.");
        }
        ctx.res.write("data: [DONE]\n\n")
        ctx.res.end();
    }

    // Relays Bedrock's stream to the client and returns the call's usage. chat() records it and ends the stream.
    async chatStream(ctx: any, input: any, chatRequest: ChatRequest): Promise<ResponseData | undefined> {
        // // let i = 0;
        // writeFile('./api-test/output.txt', JSON.stringify(chatRequest, null, 2), 'utf8', (err) => {
        //     if (err) {
        //         console.error('写入文件时出错:', err);
        //         return;
        //     }
        //     console.log('文件已成功写入');
        // });

        // console.log(JSON.stringify(input, null, 2));
        const command = new ConverseStreamCommand(input);
        const response = await this.client.send(command);

        let usage: ResponseData | undefined;
        if (response.stream) {
            let responseText = "";
            const reqId = this.newRequestID();
            // ctx.res.write("data: " + WebResponse.wrap(0, chatRequest.model, "", null, null, null, reqId) + "\n\n");

            let index = 0;
            let think_end = false;
            let finish_reason = "stop";

            // 跟踪多个 tool calls: contentBlockIndex -> tool index
            const toolCallIndexMap: Map<number, number> = new Map();
            let nextToolIndex = 0;

            for await (const item of response.stream) {
                // console.log("--stream item--", JSON.stringify(item, null, 2));

                if (item.contentBlockStart?.start?.toolUse) {
                    const contentBlockIndex = item.contentBlockStart.contentBlockIndex;
                    const toolIndex = nextToolIndex++;
                    toolCallIndexMap.set(contentBlockIndex, toolIndex);

                    const xblock = {
                        "index": toolIndex,
                        "id": item.contentBlockStart.start.toolUse.toolUseId,
                        "type": "function",
                        "function": {
                            "name": item.contentBlockStart.start.toolUse.name,
                            "arguments": ""
                        }
                    };
                    ctx.res.write("data: " + WebResponse.wrapToolUse(index, chatRequest.model, [xblock], reqId) + "\n\n");
                }

                if (item.messageStop?.stopReason) {
                    finish_reason = item.messageStop.stopReason;
                    switch (finish_reason) {
                        case "end_turn":
                            finish_reason = "stop";
                            break;
                        case "tool_use":
                            finish_reason = "tool_calls";
                            break;
                        case "max_tokens":
                            finish_reason = "length";
                            break;
                        case "stop_sequence":
                            finish_reason = "stop";
                            break;
                        case "guardrail_intervened":
                        case "content_filtered":
                            finish_reason = "content_filter";
                            break;
                        default:
                            finish_reason = "stop";
                            break;
                    }
                }

                if (item.contentBlockDelta) {
                    const contentBlockIndex = item.contentBlockDelta.contentBlockIndex;
                    const thinkingContent = item.contentBlockDelta.delta?.reasoningContent?.text;
                    const content = item.contentBlockDelta.delta?.text;
                    const tool_use_args = item.contentBlockDelta.delta?.toolUse?.input;

                    if (tool_use_args !== undefined) {
                        // 获取该 content block 对应的 tool index
                        const toolIndex = toolCallIndexMap.get(contentBlockIndex) ?? 0;
                        const xblock = {
                            "index": toolIndex,
                            "function": {
                                "arguments": tool_use_args
                            }
                        };
                        ctx.res.write("data: " + WebResponse.wrapToolUse(index, chatRequest.model, [xblock], reqId) + "\n\n");
                    }

                    if (thinkingContent && index == 1) {
                        responseText += "<think>";
                    }
                    if (thinkingContent) {
                        responseText += thinkingContent;
                        ctx.res.write("data: " + WebResponse.wrapReasoning(index, chatRequest.model, thinkingContent, reqId) + "\n\n");
                    }
                    if (content && index > 1 && !think_end) {
                        think_end = true;
                        responseText += "</think>";
                    }
                    if (content) {
                        responseText += content;
                        ctx.res.write("data: " + WebResponse.wrap(index, chatRequest.model, content, null, null, null, reqId) + "\n\n");
                    }

                    index++;
                }
                if (item.metadata) {
                    // console.log(item);
                    const tokens = converseUsageOf(item.metadata.usage);
                    const first_byte_latency = item.metadata.metrics.latencyMs;

                    ctx.res.write("data: " + WebResponse.wrap(index, chatRequest.model, "", finish_reason, tokens.output_tokens, tokens.input_tokens, reqId) + "\n\n");
                    usage = {
                        text: responseText,
                        ...tokens,
                        invocation_latency: 0,
                        first_byte_latency
                    }
                }
            }
        } else {
            throw new Error("No response.");
        }
        return usage;
    }

    async completeSync(ctx: any, input: any, chatRequest: ChatRequest, session_id: string) {
        const command = new ConverseCommand(input);
        const apiResponse = await this.client.send(command);

        const content = apiResponse.output.message?.content;
        // console.log("ori content:", JSON.stringify(content, null, 2));
        const tokens = converseUsageOf(apiResponse.usage);
        const totalTokens = apiResponse.usage?.totalTokens;
        const { latencyMs } = apiResponse.metrics;
        const response: ResponseData = {
            text: content[0].text,
            ...tokens,
            invocation_latency: 0,
            first_byte_latency: latencyMs
        }
        await this.saveThread(ctx, session_id, chatRequest, response);

        const choices = content.map((c: any, index: number) => {
            if (c.text) {
                return {
                    index,
                    text: c.text
                }
            }
        });
        return {
            model: chatRequest.model,
            choices, usage: {
                completion_tokens: tokens.output_tokens,
                prompt_tokens: tokens.input_tokens,
                total_tokens: totalTokens
            }
        };

    }

    // Sends a non-stream call. This is all that chat() retries: it records and converts the answer afterwards.
    async chatSync(ctx: any, input: any, chatRequest: ChatRequest): Promise<ConverseCommandOutput> {
        return this.client.send(new ConverseCommand(input));
    }

    // Converts Bedrock's answer to a non-stream call into the OpenAI response body.
    chatSyncBody(apiResponse: ConverseCommandOutput, chatRequest: ChatRequest) {
        const content = apiResponse.output.message?.content;
        // console.log("ori content:", JSON.stringify(apiResponse, null, 2));
        const tokens = converseUsageOf(apiResponse.usage);
        const totalTokens = apiResponse.usage?.totalTokens;
        const { requestId } = apiResponse["$metadata"];

        const choices = [];
        let assistantMessage: any = { role: "assistant" };
        let hasReasoningContent = false;
        let hasContent = false;
        let hasToolCalls = false;

        // console.log(1111, content);

        content.map((c: any, index: number) => {
            if (c.reasoningContent) {
                assistantMessage.reasoning_content = c.reasoningContent.reasoningText?.text;
                hasReasoningContent = true;
            }
            if (c.text) {
                assistantMessage.content = c.text;
                hasContent = true;
            }

            if (c.toolUse) {
                assistantMessage.tool_calls = [
                    ...(assistantMessage.tool_calls ?? []),
                    {
                        id: c.toolUse.toolUseId,
                        type: "function",
                        function: {
                            name: c.toolUse.name,
                            arguments: JSON.stringify(c.toolUse.input)
                        }
                    }
                ];
                hasToolCalls = true;
            }
            // if (c.toolUse) {
            //     choices.push({
            //         message: {
            //             role: "assistant",
            //             tool_calls: [
            //                 {
            //                     id: c.toolUse.id,
            //                     type: "function",
            //                     function: {
            //                         name: c.toolUse.name,
            //                         // arguments: c.toolUse.input //fix to fit openai schema.
            //                         arguments: JSON.stringify(c.toolUse.input) //fix to fit openai schema.
            //                     }
            //                 }
            //             ]
            //         }
            //     });
            // }
        });

        if (hasReasoningContent || hasContent || hasToolCalls) {
            choices.unshift({
                index: 0,
                message: assistantMessage
            });
        }
        return {
            id: requestId,
            model: chatRequest.model,
            choices, usage: {
                completion_tokens: tokens.output_tokens,
                prompt_tokens: tokens.input_tokens,
                total_tokens: totalTokens
            }
        };
    }

    /**
     * Anthropic Messages API compatible chat
     * Reuses the same Bedrock Converse payload builder, but responds in Anthropic schema.
     */
    async chatAnthropic(chatRequest: ChatRequest, session_id: string, ctx: any) {
        await this.init();

        const payload = await this.chatMessageConverter.toPayload(chatRequest, this.modelData.config);
        payload['modelId'] = this.modelId;

        ctx.status = 200;

        if (chatRequest.stream) {
            ctx.set({
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            });
            await this.chatAnthropicStream(ctx, payload, chatRequest, session_id);
        } else {
            ctx.set({ 'Content-Type': 'application/json' });
            ctx.body = await this.chatAnthropicSync(ctx, payload, chatRequest, session_id);
        }
    }

    async chatAnthropicStream(ctx: any, input: any, chatRequest: ChatRequest, session_id: string) {
        
        const command = new ConverseStreamCommand(input);
        const response = await this.client.send(command);

        if (!response.stream) throw new Error('No response stream.');

        const msgId = AnthropicResponse.messageId();
        let responseText = '';
        let tokens = converseUsageOf();
        let stopReason = 'end_turn';
        let blockIndex = 0;
        // contentBlockIndex (Bedrock) -> { toolIndex, toolId, toolName, argsBuffer }
        const toolBlockMap: Map<number, { index: number, id: string, name: string, args: string }> = new Map();
        let nextToolIndex = 0;
        let textBlockOpen = false;
        let thinkBlockOpen = false;

        ctx.res.write(AnthropicResponse.ping());
        // message_start with placeholder input tokens (updated at end)
        ctx.res.write(AnthropicResponse.messageStart(msgId, chatRequest.model, 0));

        for await (const item of response.stream) {
            // Tool use block start
            if (item.contentBlockStart?.start?.toolUse) {
                const cbIdx = item.contentBlockStart.contentBlockIndex;
                const tu = item.contentBlockStart.start.toolUse;
                const toolIdx = nextToolIndex++;
                toolBlockMap.set(cbIdx, { index: blockIndex, id: tu.toolUseId, name: tu.name, args: '' });
                ctx.res.write(AnthropicResponse.contentBlockStart(blockIndex, {
                    type: 'tool_use',
                    id: tu.toolUseId,
                    name: tu.name,
                    input: {}
                }));
                blockIndex++;
            }

            if (item.contentBlockDelta) {
                const cbIdx = item.contentBlockDelta.contentBlockIndex;
                const delta = item.contentBlockDelta.delta;

                // Thinking / reasoning
                if (delta?.reasoningContent?.text) {
                    if (!thinkBlockOpen) {
                        ctx.res.write(AnthropicResponse.contentBlockStart(blockIndex, { type: 'thinking', thinking: '' }));
                        thinkBlockOpen = true;
                    }
                    ctx.res.write(AnthropicResponse.contentBlockDelta(blockIndex, {
                        type: 'thinking_delta',
                        thinking: delta.reasoningContent.text
                    }));
                }

                // Text
                if (delta?.text) {
                    if (thinkBlockOpen) {
                        ctx.res.write(AnthropicResponse.contentBlockStop(blockIndex));
                        thinkBlockOpen = false;
                        blockIndex++;
                    }
                    if (!textBlockOpen) {
                        ctx.res.write(AnthropicResponse.contentBlockStart(blockIndex, { type: 'text', text: '' }));
                        textBlockOpen = true;
                    }
                    responseText += delta.text;
                    ctx.res.write(AnthropicResponse.contentBlockDelta(blockIndex, {
                        type: 'text_delta',
                        text: delta.text
                    }));
                }

                // Tool input args
                if (delta?.toolUse?.input !== undefined) {
                    const tb = toolBlockMap.get(cbIdx);
                    if (tb) {
                        tb.args += delta.toolUse.input;
                        ctx.res.write(AnthropicResponse.contentBlockDelta(tb.index, {
                            type: 'input_json_delta',
                            partial_json: delta.toolUse.input
                        }));
                    }
                }
            }

            if (item.contentBlockStop) {
                const cbIdx = item.contentBlockStop.contentBlockIndex;
                if (toolBlockMap.has(cbIdx)) {
                    const tb = toolBlockMap.get(cbIdx)!;
                    ctx.res.write(AnthropicResponse.contentBlockStop(tb.index));
                } else if (textBlockOpen) {
                    ctx.res.write(AnthropicResponse.contentBlockStop(blockIndex));
                    textBlockOpen = false;
                    blockIndex++;
                } else if (thinkBlockOpen) {
                    ctx.res.write(AnthropicResponse.contentBlockStop(blockIndex));
                    thinkBlockOpen = false;
                    blockIndex++;
                }
            }

            if (item.messageStop?.stopReason) {
                stopReason = AnthropicResponse.mapStopReason(item.messageStop.stopReason);
            }

            if (item.metadata) {
                tokens = converseUsageOf(item.metadata.usage);
            }
        }

        // Recorded before the stream ends, as chat() does, so the call is charged by the time the client sees
        // message_stop. A failure to record is logged and does not keep the end of the stream from the client.
        try {
            await this.saveThread(ctx, session_id, chatRequest, {
                text: responseText,
                ...tokens,
                invocation_latency: 0,
                first_byte_latency: 0
            });
        } catch (error) {
            ctx.logger.error({ message: 'bedrock-converse could not record the call', error: error instanceof Error ? error.message : String(error), modelId: this.modelId });
        }

        ctx.res.write(AnthropicResponse.messageDelta(stopReason, tokens.output_tokens));
        ctx.res.write(AnthropicResponse.messageStop());
        ctx.res.end();
    }

    async chatAnthropicSync(ctx: any, input: any, chatRequest: ChatRequest, session_id: string) {
        
        const command = new ConverseCommand(input);
        const apiResponse = await this.client.send(command);

        const rawContent = apiResponse.output.message?.content || [];
        const tokens = converseUsageOf(apiResponse.usage);
        const { latencyMs } = apiResponse.metrics;
        const stopReason = AnthropicResponse.mapStopReason(apiResponse.stopReason || 'end_turn');

        // Build Anthropic content array
        const content: any[] = [];
        let responseText = '';

        for (const c of rawContent) {
            if (c.reasoningContent) {
                content.push({ type: 'thinking', thinking: c.reasoningContent.reasoningText?.text || '' });
            }
            if (c.text) {
                responseText = c.text;
                content.push({ type: 'text', text: c.text });
            }
            if (c.toolUse) {
                content.push({
                    type: 'tool_use',
                    id: c.toolUse.toolUseId,
                    name: c.toolUse.name,
                    input: c.toolUse.input
                });
            }
        }

        await this.saveThread(ctx, session_id, chatRequest, {
            text: responseText,
            ...tokens,
            invocation_latency: 0,
            first_byte_latency: latencyMs
        });

        return AnthropicResponse.wrapSync(
            chatRequest.model,
            content,
            stopReason,
            { input_tokens: tokens.input_tokens, output_tokens: tokens.output_tokens }
        );
    }
}

class MessageConverter {

    convertImageExt(mime?: string) {
        if (mime.indexOf('image/jpeg') >= 0 || mime.indexOf('image/jpg') >= 0) {
            return 'jpeg';
        }
        if (mime.indexOf('image/png') >= 0) {
            return 'png';
        }
        if (mime.indexOf('image/gif') >= 0) {
            return 'gif';
        }
        if (mime.indexOf('image/webp') >= 0) {
            return 'webp';
        }
        return 'jpeg';
    }


    async parseImageUrl(url: string): Promise<any> {
        if (/^data:/i.test(url)) {
            const media_type = url.substring(5, url.indexOf(';'));
            const type = url.substring(url.indexOf(';') + 1, url.indexOf(','));
            const data = url.substring(url.indexOf(',') + 1);

            return {
                format: helper.convertImageExt(type), // required
                source: {
                    bytes: Buffer.from(data, 'base64')
                },
            }
        }
        // Any other URL must be http(s) on a public address; a rejection answers 400.
        const { bytes, contentType } = await fetchPublicImage(url);
        return {
            format: helper.convertImageExt(contentType), // required
            source: {
                bytes
            },
        }
    }

    async convertContent(content: any): Promise<any[]> {
        // 处理 null、undefined 或空内容
        if (content === null || content === undefined) {
            return [{
                text: "."
            }];
        }

        if (typeof content === "string") {
            if (!content || content.trim() === "") {
                return [{
                    text: "."
                }];
            }
            return [{
                text: content
            }];
        }

        const rtn: any[] = [];
        if (Array.isArray(content)) {
            for (const item of content) {
                const converted = await this.convertConverseSingleType(item);
                if (converted) {
                    rtn.push(converted);
                }
            }
        }

        // 确保返回的数组不为空，Bedrock API 要求 content 不能为空
        if (rtn.length === 0) {
            return [{
                text: "."
            }];
        }
        return rtn;
    }

    async convertConverseSingleType(contentItem: any): Promise<any> {
        if (contentItem.type === "image_url") {
            const url = contentItem.image_url.url;
            const image = await this.parseImageUrl(url);
            return {
                image
            }
        } else if (contentItem.type === "text") {
            return {
                text: contentItem.text
            }
        } else if (contentItem.type === "doc") {
            // This is for BRClient
            return {
                document: {
                    name: contentItem.doc.name,
                    format: contentItem.doc.format,
                    source: {
                        bytes: Uint8Array.from(Object.values(contentItem.doc.source.bytes)),
                        name: contentItem.doc.source.name + (new Date()).getTime(),
                        format: contentItem.doc.source.format
                    }
                }
            }
        }
        assertInlineSources(contentItem);
        return contentItem;
    }


    async toPayload(chatRequest: ChatRequest, config: any): Promise<any> {

        let maxTokens = config && config.maxTokens;
        if (!maxTokens || isNaN(maxTokens)) {
            maxTokens = 2048;
        }
        maxTokens = chatRequest.max_tokens || chatRequest.max_completion_tokens || maxTokens;

        if (config.maxTokens && (maxTokens > config.maxTokens)) {
            maxTokens = config.maxTokens;
        }
        // Resolve thinking: request body takes precedence over model config.
        // Anthropic SDK sends: { thinking: { type: "enabled", budget_tokens: N } }
        let thinking = false;
        let thinkBudget: number | undefined;

        if (chatRequest.thinking?.type === 'enabled') {
            // Client explicitly enabled thinking
            thinking = true;
            thinkBudget = chatRequest.thinking.budget_tokens;
        } else if (chatRequest.thinking?.type === 'disabled') {
            // Client explicitly disabled thinking — honour it even if config says true
            thinking = false;
        } else if (config && config.thinking) {
            // Fall back to model config (backward compat)
            thinking = true;
            thinkBudget = config.thinkBudget;
        }
        if (thinking && rejectsThinking(config.baseModelId || config.modelId)) {
            thinking = false;
        }

        if (thinking) {
            if (!thinkBudget || thinkBudget < 1024) {
                thinkBudget = 1024; // minimum budget_tokens
            }
            if (maxTokens <= thinkBudget) {
                maxTokens = thinkBudget + 1024;
            }
        }

        const pcFields = (config && config.promptCache && config.promptCache.fields) || [];
        const pcMessagePositions = (config && config.promptCache && config.promptCache.messagePositions) || [];

        const messages = chatRequest.messages;
        for (let i = 0; i < messages.length; i++) {
            // console.log("message", messages[i]);
            if (messages[i].content === null) {
                if (messages[i]?.tool_calls && messages[i].tool_calls.length > 0) {
                    messages[i].content = "正在使用工具...";
                } else {
                    messages[i].content = "";
                }
            }
        }

        const tools = chatRequest.tools;
        const tool_choice = chatRequest.tool_choice;
        const systemMessages = messages.filter(message => message.role === 'system');

        const uaMessages = messages.filter(message => message.role === 'user' || message.role === 'assistant' || message.role === 'tool' || message.role === 'function');
        let stopSequences = chatRequest.stop;

        const inferenceConfig: any = {
            maxTokens,
            temperature: chatRequest.temperature || 0.7,
            topP: chatRequest.top_p || 0.7
        };

        if (thinking) {
            delete inferenceConfig.topP;
            inferenceConfig.temperature = 1;
        }

        const additionalModelRequestFields: any = {
        }
        if (stopSequences && Array.isArray(stopSequences)) {
            inferenceConfig.stopSequences = stopSequences.slice(0, 4);
        }
        if (thinking) {
            additionalModelRequestFields.thinking = {
                type: "enabled",
                budget_tokens: thinkBudget
            }
        }

        // These models reject the parameters even when the client sent them. An application inference profile's
        // ARN does not name its model, so the check reads baseModelId first; without one, such a profile is not
        // recognised.
        const samplingDeprecated = stripDeprecatedSampling(config.baseModelId || config.modelId, inferenceConfig);

        if (config.modelId.includes("anthropic")) {
            if (!samplingDeprecated) {
                // fix: temperature and top_p cannot both be specified
                if (chatRequest.top_p && (!chatRequest.temperature)) {
                    delete inferenceConfig.temperature;
                } else {
                    delete inferenceConfig.topP;
                }
            }
            const anthropicBetaFeatures = [];
            if (config.modelId.includes("anthropic.claude-3-7-sonnet")) {
                anthropicBetaFeatures.push("output-128k-2025-02-19")
                anthropicBetaFeatures.push("token-efficient-tools-2025-02-19")
            }
            if (config.modelId.includes("anthropic.claude-sonnet-4")) {
                anthropicBetaFeatures.push("context-1m-2025-08-07")
            }
            if (config.modelId.includes("anthropic.claude-sonnet-4-5")) {
                anthropicBetaFeatures.push("context-management-2025-06-27")
            }
            additionalModelRequestFields["anthropic_beta"] = anthropicBetaFeatures;
        }
        //First element must be user message
        const newMessages = [];

        // 收集连续的 tool 消息，合并到一个 user 消息中
        let pendingToolResults: any[] = [];

        for (let i = 0; i < uaMessages.length; i++) {
            const message = uaMessages[i];

            // 处理 tool/function 角色的消息（工具返回结果）
            if (message.role === 'tool' || message.role === 'function') {
                // 提取工具返回的文本内容
                let toolResultText = '';
                if (typeof message.content === 'string') {
                    toolResultText = message.content;
                } else if (Array.isArray(message.content)) {
                    // 从数组中提取文本
                    toolResultText = message.content
                        .map((item: any) => {
                            if (typeof item === 'string') return item;
                            if (item.text) return item.text;
                            if (item.type === 'text' && item.text) return item.text;
                            return JSON.stringify(item);
                        })
                        .join('\n');
                } else if (message.content && typeof message.content === 'object') {
                    toolResultText = JSON.stringify(message.content);
                }

                // 转换为 Bedrock 的 toolResult 格式
                const toolResult = {
                    toolResult: {
                        toolUseId: message.tool_call_id,
                        content: [{ text: toolResultText || '(empty result)' }]
                    }
                };
                pendingToolResults.push(toolResult);

                // 检查下一条消息是否还是 tool 消息
                const nextMessage = uaMessages[i + 1];
                if (!nextMessage || (nextMessage.role !== 'tool' && nextMessage.role !== 'function')) {
                    // 没有更多 tool 消息，将收集的 toolResults 合并为一个 user 消息
                    newMessages.push({
                        role: 'user',
                        content: pendingToolResults
                    });
                    pendingToolResults = [];
                }
                continue;
            }

            // 处理 assistant 消息，可能包含 tool_calls
            if (message.role === 'assistant') {
                const assistantContent: any[] = [];
                const hasToolCalls = message.tool_calls && message.tool_calls.length > 0;

                // 添加文本内容（仅当有实际文本内容时）
                if (message.content) {
                    // 检查 content 是否有实际内容
                    let hasRealContent = false;
                    if (typeof message.content === 'string' && message.content.trim()) {
                        hasRealContent = true;
                    } else if (Array.isArray(message.content) && message.content.length > 0) {
                        // 检查数组中是否有实际文本
                        hasRealContent = message.content.some((item: any) => {
                            if (typeof item === 'string') return item.trim().length > 0;
                            if (item.text) return item.text.trim().length > 0;
                            if (item.type === 'text' && item.text) return item.text.trim().length > 0;
                            return false;
                        });
                    }

                    if (hasRealContent) {
                        const textContent = await this.convertContent(message.content);
                        assistantContent.push(...textContent);
                    }
                }

                // 添加 tool_calls 转换为 toolUse
                if (hasToolCalls) {
                    for (const toolCall of message.tool_calls) {
                        let toolInput = {};
                        try {
                            toolInput = typeof toolCall.function.arguments === 'string'
                                ? JSON.parse(toolCall.function.arguments)
                                : toolCall.function.arguments;
                        } catch {
                            toolInput = { raw: toolCall.function.arguments };
                        }
                        assistantContent.push({
                            toolUse: {
                                toolUseId: toolCall.id,
                                name: toolCall.function.name,
                                input: toolInput
                            }
                        });
                    }
                }

                // 确保 content 不为空（只有在没有 toolUse 时才添加占位符）
                if (assistantContent.length === 0) {
                    assistantContent.push({ text: "." });
                }

                newMessages.push({
                    role: 'assistant',
                    content: assistantContent
                });
                continue;
            }

            // 处理普通 user 消息
            if (message.role === 'user') {
                message.content = await this.convertContent(message.content);
                newMessages.push(message);
                continue;
            }
        }

        // 确保消息交替：user, assistant, user, assistant...
        const alternatingMessages = [];
        for (let i = 0; i < newMessages.length; i++) {
            const message = newMessages[i];
            const shouldBeUser = alternatingMessages.length % 2 === 0;

            if (shouldBeUser) {
                if (message.role === 'user') {
                    alternatingMessages.push(message);
                } else {
                    // 需要插入一个占位 user 消息
                    alternatingMessages.push({
                        role: 'user',
                        content: [{ text: "." }]
                    });
                    alternatingMessages.push(message);
                }
            } else {
                if (message.role === 'assistant') {
                    alternatingMessages.push(message);
                } else {
                    // 需要插入一个占位 assistant 消息
                    alternatingMessages.push({
                        role: 'assistant',
                        content: [{ text: "." }]
                    });
                    alternatingMessages.push(message);
                }
            }
        }

        // fix last message is not user:
        const lastMsg = alternatingMessages[alternatingMessages.length - 1];
        if (lastMsg && lastMsg.role !== "user") {
            alternatingMessages.push({
                role: 'user',
                content: [
                    {
                        text: "This is an automatically generated placeholder message to maintain proper API format. Please continue our previous conversation and ignore this message."
                    }
                ]
            });
        }

        // 处理 prompt cache
        if (pcFields.indexOf("messages") >= 0) {
            alternatingMessages.forEach((message, index) => {
                if (pcMessagePositions.includes(index)) {
                    message.content.push({
                        "cachePoint": {
                            "type": "default"
                        }
                    });
                }
            });
        }

        const rtn: any = { messages: alternatingMessages, inferenceConfig, additionalModelRequestFields };

        if (systemMessages.length > 0) {
            const system = [];
            systemMessages.forEach(msg => {
                if (msg.content && (typeof msg.content === "string")) {
                    system.push({ text: msg.content });
                } else if (msg.content && Array.isArray(msg.content)) {
                    msg.content.forEach((msg2: any) => {
                        msg2?.text && system.push({ text: msg2.text });
                    })
                }
            });
            // console.log("system", JSON.stringify(system, null, 2) );
            if (pcFields.indexOf("system") >= 0) {
                system.push({
                    "cachePoint": {
                        "type": "default"
                    }
                });
            }
            rtn.system = system;
        }


        let xtools: any, toolChoice: any;


        if (tools && tools.length > 0) {
            xtools = {};
            xtools = tools.map((tool: any) => ({
                toolSpec: {
                    name: tool.function?.name,
                    description: tool.function?.description || 'No description provided',
                    inputSchema: { json: tool.function?.parameters }
                }
            }));
        }

        if (tool_choice) {
            toolChoice = {};
            if (typeof tool_choice === 'string') {
                toolChoice["auto"] = {}
            } else if (typeof tool_choice === 'object' && tool_choice.type === 'function') {
                toolChoice["tool"] = { name: tool_choice.function.name }
            }
            rtn.toolConfig = {};
            rtn.toolConfig.toolChoice = toolChoice;
        }

        if (xtools || toolChoice) {
            rtn.toolConfig = {};
            xtools && (rtn.toolConfig.tools = xtools);
            toolChoice && (rtn.toolConfig.toolChoice = toolChoice);
        }

        if (rtn.toolConfig && rtn.toolConfig.tools && pcFields.indexOf("tools") >= 0) {
            rtn.toolConfig.tools.push({
                "cachePoint": {
                    "type": "default"
                }
            })
        }

        return rtn;
    }


}
