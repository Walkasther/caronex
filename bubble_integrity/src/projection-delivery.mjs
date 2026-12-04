export const developmentProjectionUrl =
  'https://caronex-46625.bubbleapps.io/version-test/api/1.1/wf/neon_projection_delivery';

// The ticket authorizes a single server-to-server lookup. The consumer never
// sends amounts, user IDs, or instructions to modify financial data in the POST.
export async function deliverProjection(item, { redeemProof, finish, fetcher = fetch }) {
  let result;
  try {
    const reply = await fetcher(developmentProjectionUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: item.delivery_ticket }),
      signal: AbortSignal.timeout(20000),
    });
    if (!reply.ok) return finish(false, 'Bubble retornou erro HTTP');
    result = (await reply.json()).response;
  } catch {
    // Bubble may complete a write after a timeout. Let the lease expire before
    // retrying so a second delivery can find and validate the existing row.
    return { status: 'await_lease' };
  }

  if (result?.projection_key !== item.projection_key ||
      !/^\d{10,20}x\d{10,24}$/.test(result?.bubble_thing_id ?? '') ||
      !await redeemProof()) {
    return finish(false, 'Bubble não confirmou a projeção');
  }
  return finish(true, result.bubble_thing_id);
}
