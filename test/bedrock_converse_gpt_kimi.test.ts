import { describe, it, expect } from 'vitest';
import BedrockConverse, { rejectsThinking } from '../src/providers/bedrock_converse';

const request = (extra: any = {}) => ({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra });

async function payloadFor(config: any, extra: any = {}): Promise<any> {
    const provider: any = new BedrockConverse();
    return provider.chatMessageConverter.toPayload(request(extra), config);
}

// Reject sampling but accept the thinking field.
const GPT_5_EARLY = ['global.openai.gpt-5.4', 'global.openai.gpt-5.5'];
const GPT = [
    'global.openai.gpt-5.6-sol', 'global.openai.gpt-5.6-terra', 'global.openai.gpt-5.6-luna',
    'global.openai.gpt-6-astra', 'global.openai.gpt-6-sol', 'global.openai.gpt-6-luna',
    'global.openai.gpt-6.1-sol', 'us.openai.gpt-6.1-sol', 'openai.gpt-6.1-sol', 'global.openai.gpt-6.1-terra',
    'global.openai.gpt-6.2-sol', 'global.openai.gpt-6.2-astra',
    // Not released yet: later GPT versions are expected to behave the same.
    'global.openai.gpt-6.3-sol', 'global.openai.gpt-7-sol',
];
const KIMI = ['global.moonshotai.kimi-k3', 'us.moonshotai.kimi-k3', 'global.moonshotai.kimi-k3.1'];

describe('bedrock-converse sampling parameters for OpenAI GPT and Kimi K3', () => {
    it.each([...GPT_5_EARLY, ...GPT, ...KIMI])('sends neither temperature nor topP to %s', async (modelId) => {
        const payload = await payloadFor({ modelId }, { temperature: 0.3, top_p: 0.9 });
        expect(payload.inferenceConfig).not.toHaveProperty('temperature');
        expect(payload.inferenceConfig).not.toHaveProperty('topP');
    });

    it.each(['openai.gpt-oss-120b-1:0', 'openai.gpt-oss-20b-1:0', 'moonshotai.kimi-k2.5', 'moonshot.kimi-k2-thinking'])(
        'still sends both to %s', async (modelId) => {
            const payload = await payloadFor({ modelId }, { temperature: 0.3, top_p: 0.9 });
            expect(payload.inferenceConfig.temperature).toBe(0.3);
            expect(payload.inferenceConfig.topP).toBe(0.9);
        });

    it('checks the base model id of an application inference profile', async () => {
        const payload = await payloadFor({
            modelId: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abcdef',
            baseModelId: 'openai.gpt-6-sol',
        }, { temperature: 0.3 });
        expect(payload.inferenceConfig).not.toHaveProperty('temperature');
    });
});

describe('bedrock-converse thinking for OpenAI GPT', () => {
    it.each(GPT)('ignores a thinking request body for %s', async (modelId) => {
        const payload = await payloadFor({ modelId, maxTokens: 4096 }, { thinking: { type: 'enabled', budget_tokens: 2048 } });
        expect(payload.additionalModelRequestFields).not.toHaveProperty('thinking');
        expect(payload.inferenceConfig).toEqual({ maxTokens: 4096 });
    });

    it('ignores thinking from the model config, which the think-budget header sets', async () => {
        const payload = await payloadFor({ modelId: 'global.openai.gpt-6-sol', thinking: true, thinkBudget: 2048 });
        expect(payload.additionalModelRequestFields).not.toHaveProperty('thinking');
    });

    it('keeps thinking for Kimi K3 and Claude', async () => {
        for (const modelId of ['global.moonshotai.kimi-k3', 'global.anthropic.claude-haiku-4-5-20251001-v1:0']) {
            const payload = await payloadFor({ modelId }, { thinking: { type: 'enabled', budget_tokens: 2048 } });
            expect(payload.additionalModelRequestFields.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
        }
        expect(rejectsThinking('global.moonshotai.kimi-k3')).toBe(false);
        for (const modelId of GPT_5_EARLY) expect(rejectsThinking(modelId)).toBe(false);
        expect(rejectsThinking('openai.gpt-oss-120b-1:0')).toBe(false);
    });
});
