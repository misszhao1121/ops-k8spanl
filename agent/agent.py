#!/usr/bin/env python3
"""Guanxing Linux agent. Standard library only; run as unprivileged user.

Linux metrics from /proc and disk usage; posts to /api/agent/report.
Requires GUANXING_SERVER, GUANXING_NODE_ID, GUANXING_AGENT_TOKEN.
"""
import argparse
import json
import os
import platform
import shutil
import socket
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def cpu_times():
    with open('/proc/stat', 'r', encoding='utf-8') as file:
        values = [int(x) for x in file.readline().split()[1:]]
    total = sum(values)
    idle = values[3] + (values[4] if len(values) > 4 else 0)
    return total, idle


def cpu_percent():
    t1, i1 = cpu_times()
    time.sleep(.6)
    t2, i2 = cpu_times()
    return round(100 * (1 - (i2 - i1) / max(1, t2 - t1)), 2)


def memory_percent():
    mem = {}
    with open('/proc/meminfo', 'r', encoding='utf-8') as file:
        for line in file:
            key, val, *_ = line.split()
            mem[key.rstrip(':')] = int(val)
    return round(100 * (1 - mem['MemAvailable'] / mem['MemTotal']), 2)


def report():
    host = os.getenv('GUANXING_SERVER', '').rstrip('/')
    node = os.getenv('GUANXING_NODE_ID', '').strip()
    token = os.getenv('GUANXING_AGENT_TOKEN', '')
    disk_path = os.getenv('GUANXING_DISK_PATH', '/')
    if not host or not node or not token:
        raise ValueError('需设置 GUANXING_SERVER、GUANXING_NODE_ID、GUANXING_AGENT_TOKEN')
    if not host.startswith(('http://', 'https://')):
        raise ValueError('服务端地址必须以 http:// 或 https:// 开头')
    disk = shutil.disk_usage(disk_path)
    payload = {
        'id': node,
        'hostname': socket.gethostname(),
        'os': f'{platform.system()} {platform.release()}',
        'cpu': cpu_percent(),
        'memory': memory_percent(),
        'disk': round(100 * disk.used / disk.total, 2)
    }
    request = Request(
        f'{host}/api/agent/report',
        data=json.dumps(payload).encode('utf-8'),
        method='POST',
        headers={
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {token}',
            'User-Agent': 'GuanxingLinuxAgent/1.0'
        }
    )
    try:
        with urlopen(request, timeout=10) as response:
            result = json.load(response)
    except HTTPError as e:
        raise RuntimeError(f'HTTP {e.code}: {e.read().decode("utf-8", "replace")[:300]}') from e
    except URLError as e:
        raise RuntimeError(f'连接服务器失败: {e.reason}') from e
    print(f'[{time.strftime("%F %T")}] 上报成功 {node}: CPU {payload["cpu"]}% / 内存 {payload["memory"]}% / 磁盘 {payload["disk"]}% — {result.get("time")}')


def main():
    if platform.system() != 'Linux':
        print('本采集 Agent 仅支持 Linux，请在被监控的 Linux 主机运行。', file=sys.stderr)
        return 2
    parser = argparse.ArgumentParser(description='观星 Linux 服务器指标采集 Agent')
    parser.add_argument('--once', action='store_true', help='仅上报一次')
    parser.add_argument('--interval', type=int, default=60, help='采集间隔（秒，默认 60）')
    args = parser.parse_args()
    while True:
        try:
            report()
        except Exception as exc:
            print(f'[{time.strftime("%F %T")}] 上报失败: {exc}', file=sys.stderr)
            if args.once:
                return 1
        if args.once:
            return 0
        time.sleep(max(15, args.interval))


if __name__ == '__main__':
    sys.exit(main())
