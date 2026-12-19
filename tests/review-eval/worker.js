// A throwaway Worker for `npm run eval:review` (scripts/review-eval.mjs): it runs the production reviewer
// (api/lib/review.js) against the real Workers AI. Never deployed; started by the script with `wrangler dev`.
import reviewModule from '../../api/lib/review.js';

export default {
  async fetch(req, env) {
    if (req.method !== 'POST') return new Response('ready');
    const { parts, model } = await req.json();
    try {
      return Response.json(await reviewModule.makeReviewer((m, input) => env.AI.run(m, input), model ? { model } : {})(parts));
    } catch (e) { return Response.json({ error: String((e && e.message) || e) }, { status: 502 }); }
  },
};
