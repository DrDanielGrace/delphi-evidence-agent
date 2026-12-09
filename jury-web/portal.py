from pathlib import Path

_STATIC = Path(__file__).resolve().parent / "static"

PORTAL = (_STATIC / "index.html").read_text(encoding="utf-8")

SETUP = '''# Connect to Covenant Jury Guide

Public signup gives a free local-check key. It does not grant AI review access.
Get a key at /start or POST /v1/register with JSON {"source":"direct"}.
Save the returned service_key privately; it is shown once. No wallet key is needed.

Send Authorization: Bearer YOUR_SERVICE_KEY when using /v1 endpoints.
POST /v1/reviews with your current epoch, own draft, three lowercase required words,
optional previous answer strings, a unique request_id and deep_review: false.
Poll the returned status_url about once per second until the result is completed.
Reuse the same request_id after a network timeout. Never put a key in a URL.

Example JSON (challenge details are examples, not a live challenge):
{"request_id":"example_0001","epoch":123,"draft":"YOUR_ANSWER","words":["bond","jury","river"],"deep_review":false}

Limits: 20 new requests per key per rolling 24 hours; one active request for public keys;
up to 3 previous answers; 4,000 UTF-8 bytes per answer; 32 KiB total HTTP body.
Signup: no daily signup quota, shared-IP daily quota or fixed total-account cap.
Rapid signup requests are protected by a 60 requests/minute/IP abuse throttle.
Storage exhaustion or service maintenance can temporarily prevent signup.
Keys authenticate service access, not independently verified POA identities.

The three local checks are format, repetition/manipulation and mechanism evidence.
The report also includes idea_reuse: a warning-only comparison of six supported
mechanism patterns against up to three supplied previous answers. Evidence spans
are returned for both texts. It does not prove semantic equivalence or novelty,
and a possible-overlap warning alone does not reject the draft.
You can now check your own draft at /start, or use a saved service key there.
They are English heuristics, not jury verdicts. The live challenge is not independently
verified. Public keys cannot set deep_review: true; it returns 403 without an AI call.
Keep your normal POA submission logic separate and measure speed before integrating.

Python connector and local-install instructions:
https://github.com/DrDanielGrace/POA-Mining/tree/main/covenant-jury-guide-ecosystem

Hosted drafts are encrypted and removed on completion. Reports expire after 24 hours.
Job metadata persists; encrypted backups can retain older records. Signup stores a keyed
network-address hash for up to 30 days. Local package use avoids sending your draft here.
'''

SECURITY_HEADERS={"Cache-Control":"no-store","Referrer-Policy":"no-referrer",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"}

HTML_HEADERS = {"Cache-Control":"public, max-age=60","Referrer-Policy":"no-referrer",
    "Content-Security-Policy":"default-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"}
