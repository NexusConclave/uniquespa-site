/**
 * /season.json: the site's seasonal look (site.json season.snow: starts, ends, theme), published so the client
 * emails (ush-agree-reminder Worker) wear the same theme on the same days as the website (Ian, 14 Dec 2026).
 * Only these three public fields; nothing else from site.json.
 */
import type { APIRoute } from 'astro';
import { site } from '../lib/site';

type Snow = { starts?: string | null; ends?: string | null; theme?: string | null };
const snow: Snow = ((site as { season?: { snow?: Snow } }).season?.snow) ?? {};

export const GET: APIRoute = () =>
  new Response(JSON.stringify({ snow: { starts: snow.starts ?? null, ends: snow.ends ?? null, theme: snow.theme ?? null } }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
