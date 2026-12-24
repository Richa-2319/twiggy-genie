export async function makeEvalUser(base, profile) {
  const response = await fetch(base + '/api/eval/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile)
  });
  if (!response.ok) throw new Error('Test token endpoint returned HTTP ' + response.status);
  return (await response.json()).token;
}

export async function chat(base, bearer, message) {
  const response = await fetch(base + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
    body: JSON.stringify({ message })
  });
  return readReply(response);
}

export async function readReply(response) {
  if (!response.ok) throw new Error('Chat returned HTTP ' + response.status);
  const frames = (await response.text()).trim().split('\n\n').map(frame => {
    const [event, data] = frame.split('\n');
    return { event: event.slice(7), payload: JSON.parse(data.slice(6)) };
  });
  const done = frames.find(frame => frame.event === 'done');
  if (!done) throw new Error(frames.find(frame => frame.event === 'chat_error')?.payload.message ?? 'Chat did not complete.');
  return {
    ...done.payload,
    frames,
    cart: frames.filter(frame => frame.event === 'cart').at(-1)?.payload,
    text: frames.filter(frame => frame.event === 'delta').map(frame => frame.payload.text).join(''),
    tools: frames.filter(frame => frame.event === 'tool' && frame.payload.status === 'running').map(frame => frame.payload.name)
  };
}
