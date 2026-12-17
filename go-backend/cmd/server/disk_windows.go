//go:build windows

package main

import (
	"path/filepath"
	"syscall"
	"unsafe"
)

// rootPathOf 取路径所在卷的根目录（如 E:\foo\bar → E:\）。
func rootPathOf(dir string) string {
	abs, err := filepath.Abs(dir)
	if err != nil {
		abs = dir
	}
	vol := filepath.VolumeName(abs)
	if vol == "" {
		return abs
	}
	return vol + "\\"
}

// diskUsage 返回目录所在磁盘的可用与总字节数（Windows 实现）。
func diskUsage(dir string) (uint64, uint64, error) {
	root, err := syscall.UTF16PtrFromString(rootPathOf(dir))
	if err != nil {
		return 0, 0, err
	}
	var free, total, totalFree uint64
	proc := syscall.NewLazyDLL("kernel32.dll").NewProc("GetDiskFreeSpaceExW")
	ret, _, err := proc.Call(
		uintptr(unsafe.Pointer(root)),
		uintptr(unsafe.Pointer(&free)),
		uintptr(unsafe.Pointer(&total)),
		uintptr(unsafe.Pointer(&totalFree)),
	)
	if ret == 0 {
		return 0, 0, err
	}
	return free, total, nil
}
