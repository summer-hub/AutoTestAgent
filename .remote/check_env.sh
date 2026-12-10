#!/bin/bash
# 检查 lycium 架构定义与构建环境
echo "=== script dir ==="
ls /data/ijk_build/tpc_c_cplusplus/lycium/script/ 2>/dev/null
echo "=== arch definitions in script ==="
grep -rn "ARCH" /data/ijk_build/tpc_c_cplusplus/lycium/script/ 2>/dev/null | grep -E "arm64|ARCH=" | head -20
echo "=== template HPKBUILD head ==="
head -40 /data/ijk_build/tpc_c_cplusplus/lycium/template/HPKBUILD 2>/dev/null
