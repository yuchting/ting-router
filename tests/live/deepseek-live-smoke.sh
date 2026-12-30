#!/usr/bin/env bash
# Manual, paid test of real clients through ting-router against DeepSeek. See README.md in this directory.
source "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/launch.sh" deepseek "$@"
