import { describe, it, expect } from 'vitest';
import BedrockConverse, { syncUsageOf } from '../src/providers/bedrock_converse';

// A reasoning model answers with a reasoning block before the text. xAI Grok sends it encrypted
// (redactedContent, no reasoningText); Claude with thinking sends reasoningText.
const reasoningFirst = (reasoningContent: any): any => ({
    output: { message: { role: 'assistant', content: [{ reasoningContent }, { text: 'OK' }] } },
    usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
    metrics: { latencyMs: 10 },
    $metadata: { requestId: 'req-1' },
});

describe.each([
    ['encrypted reasoning', { redactedContent: 'ENCRYPTED' }],
    ['plain reasoning', { reasoningText: { text: 'thinking...', signature: 'sig' } }],
])('bedrock-converse non-stream answer with %s first', (_label, reasoning) => {
    it('records the text block for the thread history', () => {
        expect(syncUsageOf(reasoningFirst(reasoning)).text).toBe('OK');
    });

    it('/v1/completions records the text and returns only text choices', async () => {
        const provider: any = new BedrockConverse();
        let saved: any;
        provider.client = { send: async () => reasoningFirst(reasoning) };
        provider.saveThread = async (_ctx: any, _session: any, _req: any, response: any) => { saved = response; };
        const result = await provider.completeSync({}, {}, { model: 'm' }, 's');
        expect(saved.text).toBe('OK');
        expect(result.choices).toEqual([{ index: 0, text: 'OK' }]);
    });
});

it('keeps the text of an answer without reasoning', () => {
    const answer: any = reasoningFirst({});
    answer.output.message.content = [{ text: 'plain' }];
    expect(syncUsageOf(answer).text).toBe('plain');
});
