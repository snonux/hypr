# hypr

<img src="logo.svg" alt="Hyperstack · Pi · FreeBSD · AI · tmux logo" width="600"/>

Automates Hyperstack GPU VM lifecycle: create, bootstrap, WireGuard tunnel, and vLLM inference.
Runs two A100 VMs concurrently — each serving a different model — with [Pi](https://pi.dev) coding agents connected to each.

## Architecture

```
  ┌─────────────┐
  │   Laptop    │
  └──────┬──────┘
         │ SSH (into bhyve VM, not the host)
         │
  FreeBSD physical host (earth)
  ┌─────────────────────────────────────────────────────────────────────────┐
  │                                                                         │
  │  Linux bhyve VM  (isolation layer)             192.168.3.2 / wg1        │
  │  ┌───────────────────────────────────────────────────────────────────┐  │
  │  │                          ▲                                        │  │
  │  │                          │ SSH                                    │  │
  │  │  tmux session  (tmux attach)                                      │  │
  │  │  ┌─────────────────────────────────────────────────────────────┐  │  │
  │  │  │  window 0                                                   │  │  │
  │  │  │  ┌───────────────────────┬─────────────────────────┐        │  │  │
  │  │  │  │ pane 0: pi-coder      │ pane 1: piq38flash       │        │  │  │
  │  │  │  │                       │                         │        │  │  │
  │  │  │  │ Pi                    │ Pi                      │        │  │  │
  │  │  │  │ Qwen3.8 27B FP8       │ Qwen3.8 Flash Next      │        │  │  │
  │  │  │  └──────────┬────────────┘└────────────┬───────────┘        │  │  │
  │  │  │             │ OpenAI API               │ OpenAI API         │  │  │
  │  │  │             │ /v1/chat/completions      │ /v1/chat/completions│ │  │
  │  │  └─────────────┼──────────────────────────┼────────────────────┘  │  │
  │  │              │                           │                        │  │
  │  └──────────────┼───────────────────────────┼────────────────────────┘  │
  │                 │ WireGuard wg1             │ WireGuard wg1             │
  └─────────────────┼───────────────────────────┼───────────────────────────┘
                    │ 192.168.3.0/24            │ 192.168.3.0/24
                    │ UDP :56710                │ UDP :56710
                    ▼                           ▼
  ┌──────────────────────────┐  ┌──────────────────────────┐
  │ VM1 (A100 80GB)          │  │ VM2 (A100 80GB)          │
  │ 192.168.3.1              │  │ 192.168.3.3              │
  │ hyperstack1.wg1          │  │ hyperstack2.wg1          │
  │                          │  │                          │
  │ vLLM :11434              │  │ vLLM :11434              │
  │ Qwen3.8 27B FP8          │  │ Qwen3.8 Flash Next      │
  │ (dense, FP8)             │  │ (MoE, AWQ-4bit)         │
  └──────────────────────────┘  └──────────────────────────┘
```

**WireGuard topology:**
- Interface `wg1` on earth carries traffic to **both** VMs simultaneously
- earth is `192.168.3.2`; VM1 is `.1`; VM2 is `.3`; tunnel port is `56710/udp`
- zen is a second client, `192.168.3.4`: `wg1-setup.sh` adds its peer to every
  VM and updates zen's own `wg1.conf` over SSH (`HYPERSTACK_WG1_ZEN`, default
  `10.30.0.172`; empty skips zen). zen's key stays on zen; its public key is
  cached in `~/.config/hypr/wg1-zen.pub`. A zen failure only warns.
- Adding VM2 to an existing wg1 tunnel: `wg1-setup.sh` adds a second `[Peer]` block without disturbing VM1
- vLLM on each VM listens on `0.0.0.0:11434`, firewalled to `192.168.3.0/24` (WireGuard subnet only)
- Pi connects directly to each VM's vLLM over the tunnel — no proxy or load balancer

## Why Pi

- **Bring-your-own model** — connects to any OpenAI-compatible endpoint; no translation proxy needed between Pi and vLLM
- **Custom providers via `models.json`** — define `hyperstack`, `hyperstack1`, and `hyperstack2` providers once; fish abbreviations route to the right VM
- **Project-local config** — symlink this repo's `pi/` directory to `~/.pi`; Pi picks up `models.json`, `settings.json`, extensions, and skills automatically
- **TypeScript extensions** — custom behaviour (web search, loop scheduler, ask-mode) lives in `pi/agent/extensions/` and loads from the symlink
- **Minimal core** — no built-in sub-agents, plan mode, or permission popups; fast TUI with mid-session model switching via `Ctrl+L`

## Prerequisites

- Hyperstack account with API key in `~/.hyperstack`
- SSH key registered in Hyperstack as `earth` (or change `ssh.hyperstack_key_name` in the TOML)
- Review `[network].allowed_ssh_cidrs` and `[network].allowed_wireguard_cidrs` in your TOML.
  The secure default is `["auto"]`, which resolves your current public egress IP to `/32`.
  Set explicit CIDRs or `HYPERSTACK_OPERATOR_CIDR` if you deploy from a different network.
- WireGuard setup script: `wg1-setup.sh` (present in this directory)
- Ruby with `toml-rb` gem: `bundle install`
- [Pi](https://pi.dev) coding agent installed

## WireGuard setup

`hyperstack.rb` runs `wg1-setup.sh` automatically during `create` and `create --vm both`.
This section explains the tunnel design for reference and manual troubleshooting.

### Tunnel design

```
earth (192.168.3.2)
  /etc/wireguard/wg1.conf
  [Interface]  Address = 192.168.3.2/24
  [Peer]  # VM1 — AllowedIPs = 192.168.3.1/32, Endpoint = <vm1-public-ip>:56710
  [Peer]  # VM2 — AllowedIPs = 192.168.3.3/32, Endpoint = <vm2-public-ip>:56710
```

A single `wg1` interface on earth carries traffic to both VMs. Each VM is a separate `[Peer]`
block. Adding VM2 to an existing tunnel with VM1 already running leaves VM1's peer untouched.

### Manual setup

```bash
# VM1 (first VM — generates fresh keys, writes /etc/wireguard/wg1.conf from scratch)
./wg1-setup.sh <vm1-public-ip>

# VM2 (additional VM — adds a [Peer] block to the existing wg1.conf)
./wg1-setup.sh <vm2-public-ip> 192.168.3.3 hyperstack2.wg1
```

### Verify the tunnel

```bash
# Show active peers and handshake times (both VMs should appear)
sudo wg show wg1

# Ping each VM through the tunnel
ping -c 3 192.168.3.1   # VM1
ping -c 3 192.168.3.3   # VM2

# Check vLLM is reachable over the tunnel
curl http://hyperstack1.wg1:11434/v1/models
curl http://hyperstack2.wg1:11434/v1/models
```

### Restart / recover

```bash
# Restart tunnel locally (e.g. after network change)
sudo systemctl restart wg-quick@wg1

# Restart tunnel on VM after a reboot (ssh via public IP since WireGuard is down)
ssh ubuntu@<vm-public-ip> 'sudo systemctl start wg-quick@wg1'

# Re-run setup when VM IP changes (e.g. after delete + recreate)
./wg1-setup.sh <new-vm1-public-ip>
./wg1-setup.sh <new-vm2-public-ip> 192.168.3.3 hyperstack2.wg1
```

## Quickstart

All commands use `ruby hyperstack.rb`. The `--vm` flag selects which VM to operate on (`1`, `2`, or `both`).

### Start a single VM

```bash
# Create VM1 (Qwen3.8 27B FP8 on A100) — builds VM, WireGuard tunnel, vLLM (~5–10 min)
ruby hyperstack.rb --vm 1 create

# Verify it's working
ruby hyperstack.rb --vm 1 test

# Connect Pi to VM1 over the WireGuard tunnel
pi --model hyperstack1/Qwen/Qwen3.8-27B-FP8
```

```bash
# Create VM2 (Qwen3.8 Flash Next INT4 on A100) — same process
ruby hyperstack.rb --vm 2 create

# Verify
ruby hyperstack.rb --vm 2 test

# Connect Pi to VM2
pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
```

### Start both VMs at once

```bash
# Deploy both VMs in parallel, set up WireGuard + vLLM (~10 min)
ruby hyperstack.rb create --vm both

# Verify each VM individually
ruby hyperstack.rb test --vm 1
ruby hyperstack.rb test --vm 2
```

### Test and connect

```bash
# Run inference tests against a specific VM
ruby hyperstack.rb --vm 1 test
ruby hyperstack.rb --vm 2 test

# Connect Pi to a VM (also available as fish abbreviations — see Using Pi below)
pi --model hyperstack1/Qwen/Qwen3.8-27B-FP8   # VM1
pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE  # VM2

# Check status of all VMs
ruby hyperstack.rb status

# Live monitoring dashboard
ruby hyperstack.rb watch
```

### Tear down

```bash
ruby hyperstack.rb --vm 1 delete   # Delete VM1 only
ruby hyperstack.rb --vm 2 delete   # Delete VM2 only
ruby hyperstack.rb delete --vm both  # Delete both
```

## Using Pi

[Pi](https://pi.dev) is the coding agent frontend used with this setup.
Each Hyperstack VM runs a vLLM instance; Pi connects to it directly over the WireGuard tunnel.

### Installation

Install Pi from [pi.dev](https://pi.dev), then link the project-local config into place:

```bash
ln -s /path/to/hypr/pi ~/.pi
```

This symlink makes Pi pick up `pi/agent/models.json` and `pi/agent/settings.json`
from this repo as its agent configuration, so the Hyperstack providers and model
definitions are available without any manual config editing.

### Fish shell abbreviations

Source `hypr.fish` or copy the abbreviations into your Fish config:

```fish
abbr pi-hyperstack         pi --model hyperstack1/Qwen/Qwen3.8-27B-FP8
abbr pi-hyperstack-qwen38  pi --model hyperstack1/Qwen/Qwen3.8-27B-FP8
abbr pi-hyperstack-qwen36  pi --model hyperstack1/Qwen/Qwen3.6-27B-FP8
abbr pi-hyperstack-gemma4  pi --model hyperstack2/cyankiwi/gemma-4-31B-it-AWQ-4bit
abbr pi-hyperstack-qwen38-flash-next pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
abbr piq38flash pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
abbr pi-hyperstack2 pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
abbr hyperstack2-qwen38-flash-next ruby ~/git/hypr/hyperstack.rb --vm 2 model switch qwen38-flash-next
```

Then launch a session after the VM(s) are up:

```fish
pi-hyperstack            # Qwen3.8 27B FP8 on VM1 (default)
pi-hyperstack-qwen38     # Qwen3.8 27B FP8 on VM1
pi-hyperstack-qwen36     # Qwen3.6 27B FP8 fallback preset on VM1
piq38flash              # Qwen3.8 Flash Next INT4 on VM2 (default)
pi-hyperstack-gemma4     # Gemma 4 31B fallback on VM2 (switch server preset first)
```

### Model configuration (`pi/agent/models.json`)

Three providers are defined, one per setup, each pointing at its vLLM endpoint over WireGuard:

| Provider | Base URL | Primary model |
|----------|----------|---------------|
| `hyperstack` | `http://hyperstack1.wg1:11434/v1` | Qwen3.8 27B FP8 (single-VM; same endpoint as `hyperstack1`) |
| `hyperstack1` | `http://hyperstack1.wg1:11434/v1` | Qwen3.8 27B FP8 (default; presets in TOML) |
| `hyperstack2` | `http://hyperstack2.wg1:11434/v1` | Qwen3.8 Flash Next INT4 (default; presets in TOML) |

Shared presets are registered under each provider. Flash Next is VM2-only and
registered under `hyperstack2`. Switch the server preset before selecting the
corresponding Pi model (see [Switching models](#switching-models)).

### Settings (`pi/agent/settings.json`)

```json
{
  "defaultProvider": "openai",
  "defaultModel": "gpt-4.1"
}
```

The default provider/model is OpenAI so that bare `pi` uses OpenAI rather than a Hyperstack VM.
Use the fish abbreviations above to route to a specific VM.

### Hot-switching models within Pi

After loading a different model on a VM with `model switch` (see [Switching models](#switching-models)),
tell Pi to use it without restarting the session:

```
model switch hyperstack1/Qwen/Qwen3.8-27B-FP8
```

Pi sends subsequent requests to the new model ID immediately; the provider base URL stays the same.

## Extensions

Custom extensions live in `pi/agent/extensions/` and are loaded automatically via the `~/.pi` symlink.

| Extension | Purpose |
|-----------|---------|
| `web-search` | `web_search` and `web_fetch` tools — DuckDuckGo search + page fetching, no API key |
| `ask-mode` | `/ask` command — restricts the model to read-only exploration tools |
| `loop-scheduler` | `/loop` and `/watch` commands — recurring prompts plus condition-driven prompts |
| `inline-bash` | `!{cmd}` syntax — expands shell output inline before sending to the model |
| `session-name` | Auto-names sessions from the first message |
| `modal-editor` | Opens an external editor (`$VISUAL`) for composing long prompts |
| `handoff` | Compacts and hands off context to a fresh session |
| `fresh-subagent` | Spawns a sub-agent in a clean context for isolated tasks |
| `reload-runtime` | `/reload-runtime` command — hot-reloads extensions without restarting Pi |
| `context-tokens` | Footer shows how much is in the context window as tokens, e.g. `9.0k/1.0M 0.9%` instead of only `0.9%/1.0M` |
| `qwen-coder-hint` | Tells Qwen Coder models there is no `submit` tool, so they end with a final answer |
| `quiet-mode` | `/quiet` command — Amp-like view, on by default (`/quiet off` to disable): no thinking, one line per tool call; `Ctrl+O` shows everything |
| `agent-plan-mode` | Integrates task management into Pi sessions |
| `mac-studio-sim` | Models paced to Mac Studio M5 Max prefill and generation speed: `mac-studio-sim/qwen4-35b-a3b` (OpenRouter Qwen4 35B-A3B, `pimac`) `mac-studio-sim/gemma4-31b` (Ollama cloud Gemma 4 31B, `pimacg`), `mac-studio-sim/mistral5-nano-95b-a7b` (OpenRouter Mistral 5 Nano as its 3-bit build, an estimate, `pimacm`) and `mac-studio-sim/muse-glimmer-1.5-30b` (OpenRouter Muse Glimmer 1.5 paced to M5 Max, `pimacgl`); `/macsim` |

### Web search

The `web-search` extension registers two LLM-callable tools:

- **`web_search`** — searches DuckDuckGo and returns up to 8 results (title, URL, snippet)
- **`web_fetch`** — fetches a URL and returns up to 12,000 characters of readable text

Example prompts:

```
Search for the vLLM 0.9.0 changelog
Find the Qwen3-Coder model card and summarize the recommended vLLM flags
```

No API key or account required. Uses DuckDuckGo's free HTML endpoint.

## VM configuration

| Config file | Default model | WireGuard IP | Hostname |
|---|---|---|---|
| `hyperstack-vm1.toml` | Qwen3.8 27B FP8 | `192.168.3.1` | `hyperstack1.wg1` |
| `hyperstack-vm2.toml` | Qwen3.8 Flash Next (AWQ INT4 + FP8 PLE) | `192.168.3.3` | `hyperstack2.wg1` |

Each VM has independent state files so they can be managed separately:

```bash
ruby hyperstack.rb --vm 1 status
ruby hyperstack.rb --vm 2 status
```

## Switching models

Each VM has named model presets in its TOML config. Hot-switch without reprovisioning:

```bash
ruby hyperstack.rb --vm 1 model switch qwen38-27b
ruby hyperstack.rb --vm 2 model switch qwen38-27b
```

Available presets (`qwen4-35b-a3b` is VM1-only and needs an H100, `qwen38-flash-next` is VM2-only; a few are tuned per VM):

| Preset | Model | VRAM | Context |
|---|---|---|---|
| `qwen38-27b` | Qwen3.8 27B FP8 (default), MTP speculative decoding on | ~29 GiB weights | 262K |
| `qwen38-flash-next` | Qwen3.8 Flash Next AWQ INT4 + FP8 PLE (VM2 default) | CPU offload required; see below | 32K |
| `gemma4-31b` | Gemma 4 31B IT (AWQ-4bit) | ~19 GB | 32K–128K (see TOML) |
| `qwen4-35b-a3b` | Qwen4-35B-A3B MoE (FP8, 3B active), MTP speculative decoding on; H100+ only | ~40 GB weights + 20.5 GB n-gram table in host RAM | 262K (1M native) |
| `qwen36-27b` | Qwen3.6 27B FP8 | ~29 GiB weights | 262K |
| `qwen25-coder-32b` | Qwen2.5-Coder-32B-Instruct (AWQ) | ~18 GB | 32K |
| `qwen3-coder-30b` | Qwen3-Coder-30B-A3B (MoE, AWQ) | ~18 GB | 65K |
| `deepseek-r1-32b` | DeepSeek-R1-Distill-Qwen-32B (AWQ) | ~18 GB | 32K |
| `qwen3-32b` | Qwen3-32B (AWQ) | ~18 GB | 32K |
| `devstral` | Devstral-Small-2507 (AWQ-4bit) | ~15 GB | 32K |

VM2 defaults to the Flash Next preset, using
[Jon-Nielsen's AWQ INT4 checkpoint with FP8 embeddings](https://huggingface.co/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE)
with a recent vLLM nightly supporting `text_config.ple_embedding_dtype`. Its
~128 GiB download includes an FP8 n-gram embedding table needing about 48 GiB
of host RAM. The preset explicitly selects `float8_e4m3fn` PLE storage and enables
[embedding CPU offload](https://recipes.vllm.ai/Qwen/Qwen3.8-Flash-Next), adds
8 GiB of dense-layer weight offload, and starts with one sequence, 32K context,
512-token prefill batches, text-only inference, eager execution and no MTP. Host
RAM must cover both offloads plus loading/runtime
headroom. Dense weights are selected explicitly because Marlin repacks INT4
experts onto the GPU. The 96% GPU budget leaves room for the KV cache.

Validated on 2026-10-26 with one A100 80GB, 118 GiB host RAM and vLLM
`0.32.1rc1.dev505+g00b6c4c56`: the Ruby inference test, exact reply, reasoning
arithmetic, streaming, and a tool-call/result round trip all passed. A warm
96-token stream measured **4.6 output tok/s**, **0.62 s to first token** and
**21.27 s total**. This configuration fits but is slow for interactive coding;
CPU offload limits decode speed. Only short prompts were tested; 32K is the
configured context limit, not a validated long-context benchmark.

```bash
ruby hyperstack.rb --vm 2 create --model qwen38-flash-next
# For an already provisioned VM2:
ruby hyperstack.rb --vm 2 model switch qwen38-flash-next
ruby hyperstack.rb --vm 2 test
```

Once the preset is serving, `piq38flash` connects Pi to it. The
`hyperstack2-qwen38-flash-next` abbreviation switches VM2's server model.

### Speculative decoding

Presets with a `speculative_config` (currently `qwen38-27b`, using Qwen3.8's built-in
MTP layer) start vLLM with `--speculative-config`. It's on by default; turn it off for
a single run with `--no-speculative` (or set `speculative_decoding = false` in `[vllm]`):

```bash
ruby hyperstack.rb --vm 1 create --no-speculative
ruby hyperstack.rb --vm 1 model switch qwen38-27b --no-speculative
ruby hyperstack.rb --vm 1 model switch qwen38-27b            # back on
```

`model switch` restarts the container when only the speculative setting changed.
Benchmark results and how to rerun them: [docs/speculative-decoding.md](docs/speculative-decoding.md).

## CLI reference

```
ruby hyperstack.rb [--vm 1|2|both] <command> [options]

Commands:
  create       Deploy a new VM and run full provisioning
  delete       Destroy the tracked VM
  status       Show VM and WireGuard status
  watch        Live dashboard: vLLM + GPU stats for all active VMs (refreshes every 2 s)
  test         Run end-to-end inference tests (vLLM)
  model switch <preset>  Hot-switch the running vLLM model

create options:
  --replace              Delete existing tracked VM before creating
  --dry-run              Print the plan without making changes
  --vllm / --no-vllm     Override config: enable/disable vLLM setup
  --ollama / --no-ollama Override config: enable/disable Ollama setup
  --model PRESET         Use a named vLLM preset at create time
  --flavor NAME          Override GPU flavor (e.g. n3-H100x1). Both TOMLs default to n3-A100x1.

create and model switch options:
  --speculative / --no-speculative  Speculative decoding for presets with a
                         speculative_config (default: on)

All commands accept --vm 1|2|both (default: 1).
```

## Configuration

Edit `hyperstack-vm1.toml` / `hyperstack-vm2.toml`.
Key sections:

| Section | Purpose |
|---------|---------|
| `[vm]` | Flavor, image, environment name |
| `[vllm]` | Model, container settings, and vLLM runtime options |
| `[vllm.presets.*]` | Named model presets for hot-switching |
| `[ollama]` | Ollama settings (disabled by default; set `install = true` to use instead) |
| `[network]` | Ports, WireGuard subnet, allowed CIDRs |
| `[wireguard]` | Auto-setup script path |

`allowed_ssh_cidrs` and `allowed_wireguard_cidrs` accept either explicit CIDRs such as
`["203.0.113.4/32"]` or `["auto"]`. `auto` resolves the current public operator IP at runtime;
set `HYPERSTACK_OPERATOR_CIDR` to override that detection when needed.

SSH host keys are pinned per state file in `<state>.known_hosts`. `delete` and `--replace`
clear that trust file for intentional reprovisioning; unexpected host key changes now fail closed.

## Automated setup reference

`hyperstack.rb` handles the full VM lifecycle automatically. All steps below
(VM creation, WireGuard tunnel, vLLM Docker container) run in a single command.

### Two-VM setup

```bash
# Deploy both VMs in parallel, set up tunnel and vLLM on each (~10 min)
ruby hyperstack.rb create --vm both

# Test each VM individually
ruby hyperstack.rb test --vm 1
ruby hyperstack.rb test --vm 2

# Launch Pi coding agents — one per terminal
pi-hyperstack         # fish abbreviation → Qwen3.8 27B FP8 on VM1
pi-hyperstack-qwen36     # fish abbreviation → Qwen3.6 27B FP8 fallback on VM1
piq38flash              # fish abbreviation → Qwen3.8 Flash Next INT4 on VM2

# Tear down both VMs
ruby hyperstack.rb delete --vm both
```

### Hot-switching models without reprovisioning

```bash
# Switch the running vLLM container to a different model preset
ruby hyperstack.rb --vm 1 model switch qwen36-27b
ruby hyperstack.rb --vm 2 model switch qwen36-27b
```

See the [VM configuration](#vm-configuration) and [Switching models](#switching-models)
sections for available presets and config options.

## Manual vLLM Docker setup

This section covers manual vLLM deployment for debugging or running outside the
automation. The `hyperstack.rb` provisioner handles all of this automatically.

### Prerequisites

- VM with NVIDIA GPU, CUDA ≥ 12.x, driver ≥ 535, and Docker with `nvidia-container-toolkit`
- WireGuard `wg1` tunnel configured (see `wg1-setup.sh`)
- If Ollama was previously running: `sudo systemctl stop ollama && sudo systemctl disable ollama`

### Storage setup

Model cache on ephemeral NVMe (fast; re-downloads if lost on VM restart):

```bash
sudo mkdir -p /ephemeral/hug
sudo chmod -R 0777 /ephemeral/hug
```

### Run the vLLM container

The model downloads on first start (~45 GB, ~2.5 min). Cold start after download: ~4–5 min.

```bash
docker pull vllm/vllm-openai:nightly

docker run -d \
  --gpus all \
  --ipc=host \
  --network host \
  --name vllm_qwen3 \
  --restart always \
  -v /ephemeral/hug:/root/.cache/huggingface \
  vllm/vllm-openai:nightly \
  --model Qwen/Qwen3.8-27B-FP8 \
  --tensor-parallel-size 1 \
  --enable-auto-tool-choice \
  --tool-call-parser qwen3_coder \
  --enable-prefix-caching \
  --gpu-memory-utilization 0.92 \
  --max-model-len 262144 \
  --host 0.0.0.0 \
  --port 11434
```

Key flags:

| Flag | Purpose |
|------|---------|
| `--gpus all` | Expose all GPUs to the container |
| `--ipc=host` | Shared memory required by CUDA (avoids `/dev/shm` limits) |
| `--network host` | Host networking so WireGuard port 11434 is directly reachable |
| `--restart always` | Auto-restart the container on VM reboot |
| `-v /ephemeral/hug:...` | Model cache on fast ephemeral NVMe |
| `--tensor-parallel-size 1` | Single GPU (use 2/4 for multi-GPU) |
| `--enable-auto-tool-choice` | Enable function/tool calling |
| `--tool-call-parser qwen3_coder` | Parser for Qwen3-Coder tool format |
| `--enable-prefix-caching` | Block-level KV cache reuse across requests |
| `--gpu-memory-utilization 0.92` | Use 92% of VRAM; rest for OS/overhead |
| `--max-model-len 262144` | Full 256k context window |
| `--host 0.0.0.0` | Bind to all interfaces (WireGuard access requires this) |
| `--port 11434` | Reuse Ollama port for firewall compatibility |

### Verify startup

```bash
# Wait for "Application startup complete"
docker logs -f vllm_qwen3 2>&1 | grep -E "startup complete|Error"

# Confirm model is loaded
curl -s http://localhost:11434/v1/models | python3 -m json.tool

# Quick inference test
curl -s http://localhost:11434/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer EMPTY" \
  -d '{"model":"Qwen/Qwen3.8-27B-FP8",
       "messages":[{"role":"user","content":"Hello"}],
       "max_tokens":50}'
```

### Firewall

```bash
sudo ufw allow from 192.168.3.0/24 to any port 11434 proto tcp comment 'vLLM via wg1'
```

### Client configuration

Use the VM's WireGuard IP (`.1` for VM1, `.3` for VM2):

```bash
# VM1 (hyperstack1.wg1 = 192.168.3.1)
OPENAI_BASE_URL=http://192.168.3.1:11434/v1 OPENAI_API_KEY=EMPTY pi

# VM2 (hyperstack2.wg1 = 192.168.3.3)
OPENAI_BASE_URL=http://192.168.3.3:11434/v1 OPENAI_API_KEY=EMPTY pi
```

### Replacing the running container

To serve a different model, stop the current container and start a new one:

```bash
docker stop vllm_qwen3 && docker rm vllm_qwen3

# Example: smaller 30B model (fits easily, faster)
docker run -d \
  --gpus all --ipc=host --network host \
  --name vllm_qwen3_30b --restart always \
  -v /ephemeral/hug:/root/.cache/huggingface \
  vllm/vllm-openai:latest \
  --model Qwen/Qwen3-Coder-30B-AWQ \
  --tensor-parallel-size 1 \
  --enable-auto-tool-choice --tool-call-parser qwen3_coder \
  --enable-prefix-caching \
  --gpu-memory-utilization 0.92 --max-model-len 131072 \
  --host 0.0.0.0 --port 11434
```

## Why vLLM instead of Ollama

- **FlashAttention v2**: ~1.5–2× faster prefill for long prompts
- **Block-level prefix caching**: KV cache blocks are hashed and shared across requests, so everything up to the first changed block is reused, even with several conversations taking turns
- **Chunked prefill**: interleaves prefill chunks with decode, so a long prompt doesn't stall running conversations
- **Marlin kernels** for AWQ MoE quantization

## Monitoring vLLM

The `watch` command provides a built-in terminal dashboard that polls all active VMs every 2 seconds:

```bash
ruby hyperstack.rb watch
```

When two VMs are active the panels are shown side-by-side; a single VM uses a vertical layout.
Press `Ctrl-C` to exit.

Each VM panel shows:

| Row | Source | What it means |
|-----|--------|---------------|
| GPU header | `nvidia-smi` | Device index, name, temperature, power draw |
| **util** bar | `nvidia-smi` | GPU compute utilisation % |
| **VRAM** bar | `nvidia-smi` | GPU memory used / total |
| **throughput** | vLLM engine log | Rolling-average prefill tok/s and decode tok/s |
| **requests** | vLLM engine log | Running / waiting / swapped request counts |
| **KV cache** bar | vLLM engine log | GPU KV-cache fill % |
| **cache hits** bar | vLLM engine log | Prefix-cache hit rate % |

Stats are collected via a single SSH call per VM over the WireGuard tunnel (`hyperstack1.wg1` etc.).
`nvidia-smi` provides hardware metrics; vLLM engine stats are read from `docker logs --tail 200`
filtered to the "Engine 0" line that vLLM emits every few seconds.

For lower-level ad-hoc inspection:

```bash
# Live engine stats (throughput, KV cache, prefix cache hit rate)
ssh ubuntu@<vm-ip> 'docker logs -f vllm_qwen38_27b 2>&1 | grep "Engine 0"'

# GPU stats (every 5 s)
ssh ubuntu@<vm-ip> 'nvidia-smi --query-gpu=temperature.gpu,utilization.gpu,power.draw,memory.used --format=csv -l 5'

# Last-minute stats (one-shot, no follow)
ssh ubuntu@<vm-ip> 'docker logs --since 1m vllm_qwen38_27b 2>&1 | grep "Engine 0"'

# Request-level monitoring
ssh ubuntu@<vm-ip> 'docker logs -f vllm_qwen38_27b 2>&1 | grep "POST"'
```

Engine metrics key fields:

| Field | Meaning |
|-------|---------|
| Avg prompt throughput | Prefill speed (tokens/s) — higher is faster |
| Avg generation throughput | Decode speed (tokens/s) |
| GPU KV cache usage | % of KV cache memory in use (proportional to active context vs max capacity) |
| Prefix cache hit rate | % of prompt tokens served from cache |
| Running / Waiting | Active and queued request counts |

Healthy baseline (H100 SXM 80GB, measured with the since-removed Nemotron-3-Super-120B AWQ):

| Metric | Expected |
|--------|----------|
| Prefill throughput | 5,000–11,000 tok/s |
| Decode throughput | 20–100 tok/s (varies with batch size) |
| KV cache usage | 2–5% for typical sessions |
| Temperature | 50–70°C under load, <50°C idle |
| Power | ~100 W idle, 300–350 W under load per GPU |

Warning signs:

- **Waiting > 0 for extended periods** — requests queuing, model overloaded
- **KV cache usage near 100%** — context too long, reduce `--max-model-len`
- **Decode throughput < 20 tok/s sustained** — possible thermal throttling
- **Prefill throughput < 2,000 tok/s** — check for CPU offload or driver issues

## Troubleshooting

| Problem | Fix |
|---------|-----|
| OOM on startup with `--max-model-len 262144` | Reduce to `131072` or `65536` |
| Prefix cache hit rate stays at 0% | Normal when prompts vary heavily turn-to-turn |
| vLLM container won't start (CUDA mismatch) | Check `nvidia-smi`; vLLM requires CUDA ≥ 12.x and driver ≥ 535 |
| Still OOM after reducing context | Lower `gpu_memory_utilization` to `0.85` or use a smaller model |

## VRAM sizing guide

Rule of thumb for a single A100 80 GB at 92% utilization (~75 GiB usable):

| Model size (params) | AWQ 4-bit VRAM | Max context (remaining for KV) |
|---|---|---|
| 7–8B | ~5 GiB | 262k+ (plenty of KV headroom) |
| 14B | ~9 GiB | 262k+ (plenty of KV headroom) |
| 30–32B | ~18 GiB | 262k (~57 GiB for KV cache) |
| 70–80B (MoE, 3B active) | ~45 GiB | 262k (~27 GiB for KV cache) |
| 70B (dense) | ~38 GiB | 131k (~37 GiB for KV cache) |
| 120B+ | won't fit | use multi-GPU or smaller quant |

Supported quantization formats:

- **AWQ** (recommended): fast Marlin kernels, good quality
- **GPTQ**: similar to AWQ, widely available
- **FP8**: 8-bit, needs Hopper+ GPUs (H100/H200)
- **BF16/FP16**: full precision, needs more VRAM

Search HuggingFace for vLLM-compatible quantized models:
`https://huggingface.co/models?search=<model-name>+awq`

## Performance characteristics

On an A100 80 GB PCIe (single GPU) with Qwen3.6 27B FP8. The vLLM throughput ranges are published benchmark numbers for this model and GPU; per-turn latency, context window and VRAM usage were measured on this setup:

| Metric | vLLM (FP8) | Ollama (Q4_K_M) |
|--------|-------------------|-----------------|
| Prefill throughput | 5,000–11,000 tok/s | ~1,000 tok/s (est.) |
| Decode throughput | 40–99 tok/s | ~40 tok/s |
| Per-turn latency | ~10–15 s | ~28 s (32k ctx) |
| Context window | 262k (full, no truncation) | 32k (was truncating) |
| VRAM usage | 75 GiB (more KV cache) | 52–61 GiB |
