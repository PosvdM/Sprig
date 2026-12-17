# 在 Git Bash 中 source 本文件，临时使用项目内的便携 Rust 工具链（不改系统环境）。
# 用法：source scripts/native-env.sh
_sprig_root="${SPRIG_TOOLING:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -W)/.tooling/rust}"
export RUSTUP_HOME="$_sprig_root/rustup"
export CARGO_HOME="$_sprig_root/cargo"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$_sprig_root/target}"
export CARGO_BUILD_JOBS=2
export PATH="$(cygpath -u "$CARGO_HOME")/bin:$PATH"
unset _sprig_root
