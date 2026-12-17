//go:build !windows

package main

import "syscall"

// diskUsage 返回目录所在磁盘的可用与总字节数（Unix 实现）。
func diskUsage(dir string) (uint64, uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, 0, err
	}
	total := st.Blocks * uint64(st.Bsize)
	free := st.Bavail * uint64(st.Bsize)
	return free, total, nil
}
