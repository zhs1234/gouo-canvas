// Package uploadlimit 在原生网关和状态接口之间共享请求体上限。
package uploadlimit

import (
	"os"
	"strconv"
)

func RequestBytes() int64 {
	mib, err := strconv.ParseInt(os.Getenv("GOUO_MAX_REQUEST_MIB"), 10, 32)
	if err != nil || mib < 2 || mib > 512 {
		return 128 << 20
	}
	return mib << 20
}
