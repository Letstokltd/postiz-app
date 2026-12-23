/**
 * Replaces the GPT-4.x models OpenAI shuts down on 2027-01-14.
 * https://help.openai.com/en/articles/20001600-migrating-from-gpt-4x-to-gpt-6-luna
 *
 * Luna reasons at `medium` unless told otherwise. `none` is OpenAI's starting
 * point for GPT-4.x work, and the only effort that allows `temperature` and
 * function tools on Chat Completions.
 */
export const LUNA = {
  model: 'gpt-6-luna',
  reasoning_effort: 'none',
} as const;

/**
 * For libraries that build the OpenAI request themselves (Mastra / AI SDK,
 * CopilotKit) and have no way to pass the effort: adds it to the request.
 */
export const lunaFetch: typeof fetch = async (input, init) => {
  if (typeof init?.body !== 'string') return fetch(input, init);

  let body: any;
  try {
    body = JSON.parse(init.body);
  } catch {
    return fetch(input, init);
  }
  if (body?.model !== LUNA.model) return fetch(input, init);

  const url = input instanceof Request ? input.url : String(input);
  if (url.includes('/responses')) {
    body.reasoning = { ...body.reasoning, effort: LUNA.reasoning_effort };
  } else {
    body.reasoning_effort = LUNA.reasoning_effort;
  }
  const headers = new Headers(init.headers);
  headers.delete('content-length');
  return fetch(input, { ...init, headers, body: JSON.stringify(body) });
};
