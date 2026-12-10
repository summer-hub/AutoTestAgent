#!/bin/bash
echo "=== soundtouch top ==="
ls /data/ijk_build/soundtouch/
echo "=== soundtouch/doc ==="
ls /data/ijk_build/soundtouch/doc/ 2>/dev/null || echo "(no doc dir)"
echo "=== libyuv top ==="
ls /data/ijk_build/libyuv/
echo "=== libyuv/doc ==="
ls /data/ijk_build/libyuv/doc/ 2>/dev/null || echo "(no doc dir)"
