# Blind `!d` replay

Test two different questions: does toning down the prompt help the current model, and which **model + effort** works best under a shared prompt? `plan.ts` pins the candidates, three independent judges and the grading rubric. Keep arms 0/1 as the same model on the current/alternative prompts. Pick one plan per directory:

- `--plan light` (default): tone down the persona and reminder, compare all models on light.
- `--plan reminder`: change **only the reminder** on the incumbent, compare all models on the original prompt. This isolates the reminder without removing the explicit request for a witty comeback.

Use the same frozen cases and a fresh directory for the second plan. Each plan generates new samples, including its own control. Compare within a run: the other replies in a ballot can affect grades.

## Run from the checkout

Use a **private directory outside git**. Raw IRC text goes to every candidate and judge; allowlist only appropriate channels and **review the sample before spending or sending**. There is basic email/long-number masking, not anonymization. Nothing posts to the channel or invokes tools.

```bash
P="$HOME/.muaddib-profiles/MuaddibLLM"
D=$(mktemp -d "$P/backtest-sarcasm.XXXXXX")
B=scripts/sarcasm-backtest
npx tsx "$B/extract.ts" --dir "$D" --logs "$P/logs" \
  --from 2026-12-05 --to 2026-12-18 --seed sarcasm-v1 --size 40 --cap 24 \
  --arc IRCnet##linux-cs --arc libera##brmlab --arc libera##retwin \
  --arc libera##brmburo --arc libera###llm
less "$D/cases.json"
```

Optional repeated `--probe DATE/ARC/FILE.log` pins specific inputs outside the sample. Cases are selected by seeded hash of relative log path, at most `--cap` per channel and spaced at least 30 minutes per channel. This samples **sarcastic mode**, including automatic dispatch and `!S`, not just explicit `!d`. The extractor uses only the first agent request, never selects on the delivered answer, and skips events, proactive calls, logs over 2 MB, overrides, non-text inputs and obvious drawing or link-only requests. This is a sample of IRC chatter, not a curated list of joke setups. Keep the frozen `cases.json` for future comparisons (copy to a fresh directory); re-extraction from changing logs can change the set.

```bash
run() { npx tsx "$B/run.ts" --home "$P" --dir "$D" --plan light --repeats 2 --concurrency 4 --budget 20 --stage "$@"; }
run prompt --limit 1   # optional smoke test
run prompt             # fresh control + light, same Astra and effort
run generate           # reuses those calls, fills remaining arms
npx tsx "$B/report.ts" --dir "$D" --blind  # blind.txt; jot down grades before revealing
run judge
npx tsx "$B/report.ts" --dir "$D"          # answers.txt and summary.txt
```

For human judging, copy `blind.txt` to `mine.txt`, fill in any subset of `Grades` lines with JSON arrays in displayed order, e.g. `Grades 0-0: [2,0,1,1,3,2,0]`. Reserve 0 for no reply or one that doesn't make sense as written in context. If you have to guess which noun a key pronoun refers to or mentally replace a verb to make the punchline work, that's 0. If you can understand it but it's a terrible joke, that's 1. Duplicate answers appear once; count the options. Leave other lines unchanged. `npx tsx "$B/report.ts" --dir "$D" --grades "$D/mine.txt"` checks that the ordering matches and reports your scores separately (one vote per conversation). Human grades are never mixed into the panel.

To check the 0/1 boundary after changing the rubric, run `SARCASM_JUDGE_TEST_HOME="$P" timeout 100 npx vitest run tests/sarcasm-backtest.test.ts`. This opts into three paid calls with synthetic Czech dialogue. It checks majority agreement on broken wording vs intelligible replies, not the humour ranking. The ordinary suite makes no paid calls. Existing runs retain their frozen rubric.

- The replay uses the logged persona, preceding IRC messages, triggering line and reminder through Muaddib's model adapter. It substitutes the two model labels and drops workspace/memory, internal monologues, tool definitions and tool-use instructions. The light variant edits two phrases in the persona and replaces the final reminder (see `prompt` in `lib.ts`). Prompt drift is an error. This measures a single text reply, not the live tool-enabled agent, classifier, retries or network delivery.
- Jobs run in deterministic shuffled order within each stage. One process per directory. Completed calls are checkpointed individually. If interrupted or a provider or ballot fails, rerun the same stage. `--limit` is a prefix for pilots; the final report requires all rows. `--budget` is a cumulative **soft** USD stop based on recorded usage, not a provider spending limit; in-flight calls, missing usage and interrupted requests can cost more. The manifest refuses changed code, plan, cases, lockfile or repeat count on resume. Provider behavior and latency can change; the seed does not make generations deterministic.
- One ballot per judge per case per take: no model labels, prompt variants or other judges' scores; independently shuffled; identical strings share one slot. Grades 0/1/2/3 mean unintelligible/flat/smile/quotable. A missing reply from a blocked candidate gets 0. If a judge refuses, exclude the entire case for all arms from quality metrics and list it. Invalid ballots or transport errors are not votes. `calls/` holds raw returned text, order mapping, costs, latencies and failures. `blind.txt` uses another order, keyed by the numbers in `answers.txt`.
- **All** includes every judge, including self. **No self** excludes a judge with the same model spec regardless of effort/prompt. **No lab** excludes the candidate's lab. These sensitivities can compare different panels. For a paired check **Neutral** uses only judges outside *both* labs on both sides (sometimes just one judge). W/T/L counts one vote per conversation from the sign of the sum of paired grade differences over judges and takes. `By take` repeats that calculation separately for each take vs the shared-prompt control. The mean grade difference vs current ± two standard errors uses one paired mean difference per conversation, a rough uncertainty guide assuming independent cases, not a significance threshold. Do not treat 40 × 2 × 3 as 240 independent conversations or tiny mean differences as decisive. Check per-judge disagreement, both takes and blind human preferences before switching production.
