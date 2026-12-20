# Keep Pi and its child tools off RAM-backed /tmp. Explicit /tmp paths
# bypass these variables; use $TMPDIR for temporary agent artifacts.
function pi --wraps pi --description 'Pi coding agent with disk-backed temporary storage'
    set -l agent_tmp "$HOME/tmp/pi"
    command mkdir -p -m 700 -- "$agent_tmp"; or return
    set -lx TMPDIR "$agent_tmp"
    set -lx TMP "$agent_tmp"
    set -lx TEMP "$agent_tmp"
    command pi $argv
end

# Dual-VM setup (hyperstack-vm1/vm2.toml -> hyperstack1/2.wg1)
# VM1 default model: Qwen3.8 27B FP8 (vLLM); VM2 default: Qwen3.8 Flash Next INT4.
abbr pi-hyperstack pi --model hyperstack1/Qwen/Qwen3.8-27B-FP8
abbr pi-hyperstack-qwen38 pi --model hyperstack1/Qwen/Qwen3.8-27B-FP8
abbr pi-hyperstack-qwen36 pi --model hyperstack1/Qwen/Qwen3.6-27B-FP8
# Qwen4 35B-A3B is a VM1 preset that needs an H100 (see hyperstack-vm1.toml):
#   ruby hyperstack.rb --vm 1 create --flavor n3-H100x1 --model qwen4-35b-a3b  (or n3-H100x1-spot)
abbr pi-hyperstack-qwen4-35b pi --model hyperstack1/Qwen/Qwen4-35B-A3B-FP8
abbr piq4moe pi --model hyperstack1/Qwen/Qwen4-35B-A3B-FP8
abbr hyperstack1-qwen4-35b ruby ~/git/hypr/hyperstack.rb --vm 1 model switch qwen4-35b-a3b
abbr pi-hyperstack-gemma4 pi --model hyperstack2/cyankiwi/gemma-4-31B-it-AWQ-4bit
abbr pi-hyperstack-qwen38-flash-next pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
abbr piq38flash pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
abbr pi-hyperstack2 pi --model hyperstack2/Jon-Nielsen/Qwen3.8-Flash-Next-AWQ-INT4-FP8PLE
abbr hyperstack2-qwen38-flash-next ruby ~/git/hypr/hyperstack.rb --vm 2 model switch qwen38-flash-next
abbr hyperstack-create ruby ~/git/hypr/hyperstack.rb create

# Local Ollama models (this laptop, CPU inference)
abbr pi-ollama-bonsai-ternary-27b pi --provider ollama --model hf.co/prism-ml/Ternary-Bonsai-27B-gguf:Q2_0
abbr pibonsai pi --provider ollama --model hf.co/prism-ml/Ternary-Bonsai-27B-gguf:Q2_0
abbr pibt pi --provider ollama --model hf.co/prism-ml/Ternary-Bonsai-27B-gguf:Q2_0
abbr pi-ollama-bonsai-1bit-27b pi --provider ollama --model hf.co/prism-ml/Bonsai-27B-gguf:Q1_0
abbr pibonsai1b pi --provider ollama --model hf.co/prism-ml/Bonsai-27B-gguf:Q1_0

# Qwen3.8 27B (local Ollama, CPU inference). Registered on the Ollama registry but
# needs a current Ollama client (pull 412s on older builds) and ~18 GB to pull.
# Qwen3.8 is currently only configured for local Ollama inference.
abbr pi-ollama-qwen38-27b pi --provider ollama --model qwen3.8:27b
abbr piq38 pi --provider ollama --model qwen3.8:27b

# Every abbr must target a model that is still served and listed in
# pi/agent/models.json; obsolete ones are pruned per docs/model-updates.md step 6.

# Ollama cloud models (name-version-paramcount). Default kimi is kimi-k3.1-pro
# (replaces kimi-k2.7-code; chat + tool-call curl tests passed for kimi-k3.1-pro
# and kimi-k3 on 2026-11-17, 1M context, tools capability). ergo (Amazon,
# 1.1T, text-only, thinking + tools) added 2026-12-20, chat + tool tests passed.
abbr pi-ollama-kimi-k26-1042b pi --provider ollama-cloud --model kimi-k2.6:cloud
abbr pik6 pi --provider ollama-cloud --model kimi-k2.6:cloud
abbr pi-ollama-kimi-k3-28t pi --provider ollama-cloud --model kimi-k3:cloud
abbr pi-ollama-kimi-k31-pro-28t pi --provider ollama-cloud --model kimi-k3.1-pro:cloud
abbr pi-ollama-kimi pi --provider ollama-cloud --model kimi-k3.1-pro:cloud
abbr pik pi --provider ollama-cloud --model kimi-k3.1-pro:cloud
abbr pik31 pi --provider ollama-cloud --model kimi-k3.1-pro:cloud
abbr pik3 pi --provider ollama-cloud --model kimi-k3:cloud
abbr kimi pi --provider ollama-cloud --model kimi-k3.1-pro:cloud
abbr pi-ollama-glm52-756b pi --provider ollama-cloud --model glm-5.2:cloud
abbr pi-ollama-glm53-756b pi --provider ollama-cloud --model glm-5.3:cloud
abbr pi-ollama-glm54-756b pi --provider ollama-cloud --model glm-5.4:cloud
abbr pi-ollama-glm53-flash pi --provider ollama-cloud --model glm-5.3-flash:cloud
abbr glm pi --provider ollama-cloud --model glm-5.4:cloud
abbr glm54 pi --provider ollama-cloud --model glm-5.4:cloud
abbr glm-flash pi --provider ollama-cloud --model glm-5.3-flash:cloud
abbr pi-ollama-gpt-oss-20b pi --provider ollama-cloud --model gpt-oss:20b-cloud
abbr pi-ollama-gpt-oss-120b pi --provider ollama-cloud --model gpt-oss:120b-cloud
abbr pi-ollama-minimax-m3 pi --provider ollama-cloud --model minimax-m3:cloud
abbr pi-ollama-gemma4-31b pi --provider ollama-cloud --model gemma4:31b-cloud
abbr pi-ollama-inkling2-small-594b pi --provider ollama-cloud --model inkling-2-small:cloud
abbr inkling pi --provider ollama-cloud --model inkling-2-small:cloud
abbr pi-ollama-ergo-11t pi --provider ollama-cloud --model ergo:cloud
abbr ergo pi --provider ollama-cloud --model ergo:cloud

# OpenRouter cloud models (OPENROUTER_API_KEY required)
abbr pi-openrouter-qwen38-27b pi --provider openrouter --model qwen/qwen3.8-27b
abbr pior38 pi --provider openrouter --model qwen/qwen3.8-27b
abbr pi-openrouter-qwen36-35b pi --provider openrouter --model qwen/qwen3.6-35b-a3b
abbr pior36moe pi --provider openrouter --model qwen/qwen3.6-35b-a3b
abbr pi-openrouter-qwen4-35b-a3b pi --provider openrouter --model qwen/qwen4-35b-a3b
abbr pior4 pi --provider openrouter --model qwen/qwen4-35b-a3b
abbr pi-openrouter-mistral5-nano pi --provider openrouter --model mistralai/mistral-5-nano
abbr piorm5 pi --provider openrouter --model mistralai/mistral-5-nano
abbr pi-openrouter-muse-glimmer-1.5 pi --provider openrouter --model meta/muse-glimmer-1.5
abbr piorgl15 pi --provider openrouter --model meta/muse-glimmer-1.5
# Same model, paced to Mac Studio M5 Max speed (pi/agent/extensions/mac-studio-sim)
abbr pi-macsim-qwen4-35b-a3b pi --model mac-studio-sim/qwen4-35b-a3b
abbr pimac pi --model mac-studio-sim/qwen4-35b-a3b
# Gemma 4 31B (dense) paced to the same Mac; answers from Ollama cloud (OLLAMA_API_KEY)
abbr pi-macsim-gemma4-31b pi --model mac-studio-sim/gemma4-31b
abbr pimacg pi --model mac-studio-sim/gemma4-31b
# Mistral 5 Nano (95B, 7B active) paced to the same Mac as its 3-bit build; an estimate, answers from OpenRouter
abbr pi-macsim-mistral5-nano pi --model mac-studio-sim/mistral5-nano-95b-a7b
abbr pimacm pi --model mac-studio-sim/mistral5-nano-95b-a7b
# Muse Glimmer 1.5 (30B dense) timing on the same Mac; answers from its predecessor Glimmer 30B until 1.5 has a tool-calling endpoint
abbr pi-macsim-muse-glimmer pi --model mac-studio-sim/muse-glimmer-1.5-30b
abbr pimacgl pi --model mac-studio-sim/muse-glimmer-1.5-30b
