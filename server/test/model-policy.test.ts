import { test } from 'node:test'
import assert from 'node:assert/strict'
import { supportedEfforts, resolveEffort } from '../../shared/model-policy.ts'
import { buildBody } from '../src/providers/chatgpt.ts'
import type { ChatRequest } from '../src/providers/types.ts'

test('effort choices match model families and live provider capabilities take precedence', () => {
  assert.deepEqual(supportedEfforts('deepseek','deepseek-flash'), ['off','low','high','max'])
  assert.deepEqual(supportedEfforts('groq','openai/gpt-oss-120b'), ['low','medium','high'])
  assert.deepEqual(supportedEfforts('groq','llama-3.3-70b-versatile'), [])
  assert.deepEqual(supportedEfforts('openai','gpt-6.1-sol'), ['low','medium','high','xhigh','max'])
  assert.deepEqual(supportedEfforts('openai','gpt-5.2'), ['off','low','medium','high','xhigh'])
  assert.deepEqual(supportedEfforts('xai','grok-3-mini'), ['low','high'])
  assert.deepEqual(supportedEfforts('venice','new-model',{reasoningLevels:['off','high']}), ['off','high'])
  assert.deepEqual(supportedEfforts('local','unrecognized'), [])
  assert.equal(resolveEffort('deepseek','deepseek-flash','medium'), 'low')
  assert.equal(resolveEffort('groq','openai/gpt-oss-120b','max'), 'high')
  assert.equal(resolveEffort('openai','gpt-6.1-sol','off'), 'low')
  assert.equal(resolveEffort('venice','new-model','auto',{reasoningLevels:['off','low','high'],reasoningDefault:'low'}), 'low')
})

test('Responses retains high/max effort, cached prefixes and encrypted reasoning without plan-forbidden fields', () => {
  const req: ChatRequest = { model:'gpt-6.1-sol',system:'Stable instruction',messages:[{role:'user',content:'Hello'}],tools:[],reasoning:'max',cacheKey:'agent:test',userId:'test',maxTokens:2000 }
  const body = buildBody(req)
  assert.deepEqual(body.reasoning,{effort:'max',summary:'auto'})
  assert.equal(body.prompt_cache_key,'agent:test')
  assert.equal(body.store,false)
  assert.deepEqual(body.include,['reasoning.encrypted_content'])
  assert.equal(body.max_output_tokens,undefined)
  assert.equal(buildBody({...req,model:'gpt-4.1'}).reasoning,undefined)
})
