# Model providers

AD NOVA AI CODER routes every agent call through one gateway. Providers are rows in the database
and can be managed from **Settings → Model providers** (admins) or seeded from environment
variables. Local inference is the default; paid models are refused while the spending limit is
zero.

## Local: Ollama (recommended, £0 per token)

On the inference host:

```bash
# Allow the AD NOVA server to reach it over the LAN
OLLAMA_HOST=0.0.0.0:11434 ollama serve
ollama pull qwen2.5-coder:7b
ollama list
```

In AD NOVA:

- **Settings → Model providers → Add or update**: id `ollama`, kind `Ollama`, base URL
  `http://<inference-host>:11434`, models `qwen2.5-coder:7b,qwen2.5-coder:14b`.
- Press **Test**; a healthy provider reports the Ollama version and model count.
- Or set `OLLAMA_URL` / `OLLAMA_MODELS` in `.env` before first start.

`adnova doctor` performs the same checks from the terminal.

### Choosing a model for coding agents

Tool calling is required. Prefer instruction-tuned coder models with native tool support:

| Model | Approx. Q4 size | Notes |
| --- | --- | --- |
| `qwen2.5-coder:7b` | ~4.4 GB | Good default; reliable tool calls; fits one 8 GB GPU |
| `qwen2.5-coder:14b` | ~9 GB | Better reasoning; needs 2 GPUs or CPU+RAM |
| `llama3.1:8b` | ~4.9 GB | General purpose, weaker at code edits |
| `deepseek-coder-v2:16b` | ~9 GB | Strong code model, slower |

Larger models (32B+) generally need more VRAM than a Tesla M10 provides per GPU and will spill to
CPU, which is dramatically slower.

### Tesla M10 / Dell R620 notes

- An M10 is **four** Maxwell GPUs with **8 GB each** (32 GB total). A model must fit in one GPU
  unless you enable multi-GPU splitting (`OLLAMA_SCHED_SPREAD=1`), which is slower per token.
- Maxwell is compute capability 5.2 and is no longer a primary target for current CUDA builds.
  Before relying on GPU inference, confirm Ollama actually offloads layers: run a prompt and check
  `ollama ps` (look for `100% GPU`) and the server log for CUDA initialisation messages.
- If GPU offload fails, Ollama falls back to CPU. With dual Xeons and 192 GB RAM you can run 7B–14B
  models on CPU: usable for agent work, but expect low single-digit tokens/second and long runs.
- Set `OLLAMA_NUM_PARALLEL=1` on a single GPU to avoid VRAM thrashing between the plan step and
  implementation steps.

**No benchmarks are claimed here.** This build environment has no Ollama installation or GPU, so
the numbers above are model sizes, not measurements. Benchmark on your hardware and record the
result:

```bash
ollama run qwen2.5-coder:7b --verbose "Write a TypeScript function that deduplicates an array."
# reports total duration, load duration, prompt eval rate, eval rate
curl -s http://localhost:11434/api/ps | jq
nvidia-smi            # memory used per M10 GPU
```

Practical guidance: if eval rate is below ~4 tokens/s, agent runs will feel stalled; use a 7B
model, reduce the context window (`num_ctx`), and keep tasks small.

### Context length

Ollama's default context is often 2048–4096 tokens, which is too small for agent work. Set it in
the provider's model options or a Modelfile:

```
FROM qwen2.5-coder:7b
PARAMETER num_ctx 16384
```

Then register the model name you built. AD NOVA's gateway rejects a request that cannot fit the
model's declared context window with a clear error instead of truncating silently.

## Cloud: OpenAI-compatible

Any endpoint implementing `POST /chat/completions` with SSE streaming and tool calls works:

| Service | `baseUrl` | Key |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | provider key |
| vLLM / TGI | `http://gpu-host:8000/v1` | usually none |
| LM Studio | `http://host:1234/v1` | none |
| llama.cpp server | `http://host:8080/v1` | none |

```bash
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_API_KEY=…
OPENAI_MODELS=gpt-4o-mini
ADNOVA_SPEND_LIMIT_USD=5
```

Pricing defaults live in `core/src/config.ts` (`KNOWN_PRICES`). Unknown paid models default to a
non-zero price, so they are never accidentally treated as free. Adjust or add entries for your
providers; the gateway uses them for the per-run cost figure and the spend cap.

## Cloud: Anthropic

```
ANTHROPIC_API_KEY=…
ANTHROPIC_MODELS=claude-3-5-haiku-latest
```

Implemented against the Messages API with streaming and `tool_use`/`tool_result` translation.
Tool-result handling and streamed tool arguments are covered by the adapter design; the automated
tests exercise the OpenAI-compatible and Ollama adapters, not a live Anthropic account.

## Free tiers

Genuinely free cloud inference exists (vendor trial credits, small free tiers), but **no tier is
unlimited**. This project does not register for or spend on any service. If you add a free-tier
key:

- Treat it as paid with a cap of what you are willing to lose.
- Expect rate limits; the gateway retries 429s with backoff and can fall back to a local model.
- Never enter a key into a shared instance; keys are encrypted per server, not per user.

## Fallbacks and health

- Each Ollama model falls back to the other installed Ollama models in order.
- Retries: 2 by default with exponential backoff (400 ms, 800 ms). Connection-refused and DNS
  failures are not retried, so an offline provider fails in under a second with an actionable
  message.
- Provider health is cached for 15 s and shown in Settings and `adnova doctor`.

## Cost control

```bash
ADNOVA_SPEND_LIMIT_USD=0     # default: refuse every paid model
ADNOVA_SPEND_LIMIT_USD=10    # allow up to $10 of recorded usage
```

Every run records `prompt_tokens`, `completion_tokens` and an estimated `cost_usd` in
`usage_events`; `/api/usage` aggregates per user, model and day. The limit is global (all users)
and is enforced before the provider call, so a run cannot overshoot by more than one request.
Daily token allowances per plan are enforced in the chat endpoint.

To disable cloud providers entirely, delete them in Settings or leave `ADNOVA_SPEND_LIMIT_USD=0`.
