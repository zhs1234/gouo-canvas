package model

import (
	"errors"
	"fmt"
	"math"
	"one-api/common"
	"one-api/common/config"
	"one-api/common/logger"
	"one-api/common/redis"
	"strings"
	"time"

	"github.com/shopspring/decimal"
	"gorm.io/datatypes"
	"gorm.io/gorm"
)

type OrderStatus string

const (
	OrderStatusPending OrderStatus = "pending"
	OrderStatusSuccess OrderStatus = "success"
	OrderStatusFailed  OrderStatus = "failed"
	OrderStatusClosed  OrderStatus = "closed"
)

type Order struct {
	ID            int          `json:"id"`
	UserId        int          `json:"user_id"`
	GatewayId     int          `json:"gateway_id"`
	TradeNo       string       `json:"trade_no" gorm:"type:varchar(50);uniqueIndex"`
	GatewayNo     string       `json:"gateway_no" gorm:"type:varchar(100)"`
	Amount        int          `json:"amount" gorm:"default:0"`
	OrderAmount   float64      `json:"order_amount" gorm:"type:decimal(10,2);default:0"`
	OrderCurrency CurrencyType `json:"order_currency" gorm:"type:varchar(16)"`
	Quota         int          `json:"quota" gorm:"type:int;default:0"`
	// 光构积分包下单时的到账积分，汇率以后变了也按下单时显示；旧订单为 0
	Points    int            `json:"points" gorm:"default:0"`
	Fee       float64        `json:"fee" gorm:"type:decimal(10,2);default:0"`
	Discount  float64        `json:"discount" gorm:"type:decimal(10,2);default:0"`
	Status    OrderStatus    `json:"status" gorm:"type:varchar(32)"`
	CreatedAt int            `json:"created_at"`
	UpdatedAt int            `json:"-"`
	DeletedAt gorm.DeletedAt `json:"-" gorm:"index"`
}

// 查询并关闭未完成的订单
func CloseUnfinishedOrder() error {
	// 关闭超过 3 小时未支付的订单
	unixTime := time.Now().Unix() - 3*3600
	return DB.Model(&Order{}).Where("status = ? AND created_at < ?", OrderStatusPending, unixTime).Update("status", OrderStatusClosed).Error
}

func GetOrderByTradeNo(tradeNo string) (*Order, error) {
	var order Order
	err := DB.Where("trade_no = ?", tradeNo).First(&order).Error
	return &order, err
}

func GetUserOrder(userId int, tradeNo string) (*Order, error) {
	var order Order
	err := DB.Where("user_id = ? AND trade_no = ?", userId, tradeNo).First(&order).Error
	return &order, err
}

func (o *Order) Insert() error {
	return DB.Create(o).Error
}

func (o *Order) Update() error {
	return DB.Save(o).Error
}

// 订单状态与到账一起提交；条件更新同时负责跨实例的回调幂等。
func CompletePaidOrder(tradeNo, gatewayNo string, gatewayID int, amount string, currency CurrencyType, sourceIP string) (*Order, bool, error) {
	if len(amount) > 16 || strings.ContainsAny(amount, "eE") {
		return nil, false, errors.New("支付金额格式无效")
	}
	paid, err := decimal.NewFromString(amount)
	if err != nil || !paid.IsPositive() || tradeNo == "" || gatewayNo == "" {
		return nil, false, errors.New("支付通知参数无效")
	}
	var order Order
	credited := false
	err = DB.Transaction(func(tx *gorm.DB) error {
		// 本地超时关闭不代表网关撤销付款，仍接收验签后的延迟到账。
		res := tx.Model(&Order{}).Where("trade_no = ? AND gateway_id = ? AND status IN ?", tradeNo, gatewayID, []OrderStatus{OrderStatusPending, OrderStatusClosed}).
			Updates(map[string]any{"status": OrderStatusSuccess, "gateway_no": gatewayNo})
		if res.Error != nil {
			return res.Error
		}
		if err := tx.Where("trade_no = ? AND gateway_id = ?", tradeNo, gatewayID).First(&order).Error; err != nil {
			return err
		}
		if math.IsNaN(order.OrderAmount) || math.IsInf(order.OrderAmount, 0) || !paid.Equal(decimal.NewFromFloat(order.OrderAmount)) || currency != order.OrderCurrency || order.Quota <= 0 || order.Quota > math.MaxInt32 {
			return errors.New("支付金额或币种与订单不符")
		}
		if order.Status != OrderStatusSuccess || order.GatewayNo != gatewayNo {
			return errors.New("订单状态或支付流水不符")
		}
		if res.RowsAffected == 0 {
			return nil
		}
		res = tx.Model(&User{}).Where("id = ? AND quota <= ?", order.UserId, math.MaxInt32-order.Quota).
			UpdateColumn("quota", gorm.Expr("quota + ?", order.Quota))
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return errors.New("充值用户不存在或余额超出范围")
		}
		// 网关只能在订单、余额与充值流水一起提交之后收到成功响应。
		var user User
		if err := tx.Select("username").First(&user, order.UserId).Error; err != nil {
			return fmt.Errorf("读取充值用户失败: %v", err)
		}
		label := common.LogQuota(order.Quota)
		if order.Points > 0 {
			label = fmt.Sprintf("%d 积分", order.Points)
		}
		entry := Log{
			UserId: order.UserId, Username: user.Username, Quota: order.Quota,
			Type: LogTypeTopup, CreatedAt: time.Now().Unix(), SourceIp: sourceIP,
			Content:  fmt.Sprintf("在线充值成功，充值 %s，支付金额：%.2f %s", label, order.OrderAmount, order.OrderCurrency),
			Metadata: datatypes.NewJSONType(map[string]any{"trade_no": order.TradeNo, "gateway_id": gatewayID, "points": order.Points}),
		}
		if err := tx.Create(&entry).Error; err != nil {
			return fmt.Errorf("写入充值流水失败: %v", err)
		}
		credited = true
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	if config.RedisEnabled {
		if err := redis.RedisDel(fmt.Sprintf(UserQuotaCacheKey, order.UserId)); err != nil {
			logger.SysError("充值余额缓存失效失败: " + err.Error())
		}
	}
	return &order, credited, nil
}

var allowedOrderFields = map[string]bool{
	"id":         true,
	"gateway_id": true,
	"user_id":    true,
	"status":     true,
	"created_at": true,
}

type SearchOrderParams struct {
	UserId         int    `form:"user_id"`
	GatewayId      int    `form:"gateway_id"`
	TradeNo        string `form:"trade_no"`
	GatewayNo      string `form:"gateway_no"`
	Status         string `form:"status"`
	StartTimestamp int64  `form:"start_timestamp"`
	EndTimestamp   int64  `form:"end_timestamp"`
	PaginationParams
}

func GetOrderList(params *SearchOrderParams) (*DataResult[Order], error) {
	var orders []*Order

	db := DB.Omit("key")
	if params.GatewayId != 0 {
		db = db.Where("gateway_id = ?", params.GatewayId)
	}
	if params.UserId != 0 {
		db = db.Where("user_id = ?", params.UserId)
	}

	if params.TradeNo != "" {
		db = db.Where("trade_no = ?", params.TradeNo)
	}

	if params.GatewayNo != "" {
		db = db.Where("gateway_no = ?", params.GatewayNo)
	}

	if params.Status != "" {
		db = db.Where("status = ?", params.Status)
	}

	if params.StartTimestamp != 0 {
		db = db.Where("created_at >= ?", params.StartTimestamp)
	}
	if params.EndTimestamp != 0 {
		db = db.Where("created_at <= ?", params.EndTimestamp)
	}

	return PaginateAndOrder(db, &params.PaginationParams, &orders, allowedOrderFields)
}

type OrderStatistics struct {
	Quota         int64   `json:"quota"`
	Money         float64 `json:"money"`
	OrderCurrency string  `json:"order_currency"`
}

func GetStatisticsOrder() (orderStatistics []*OrderStatistics, err error) {
	err = DB.Model(&Order{}).Select("sum(quota) as quota, sum(order_amount) as money, order_currency").Where("status = ?", OrderStatusSuccess).Group("order_currency").Scan(&orderStatistics).Error
	return orderStatistics, err
}

type OrderStatisticsGroup struct {
	Date        string  `json:"date"`
	OrderAmount float64 `json:"order_amount"`
}

func GetStatisticsOrderByPeriod(startTimestamp, endTimestamp int64) (orderStatistics []*OrderStatisticsGroup, err error) {
	groupSelect := getTimestampGroupsSelect("created_at", "day", "date")

	err = DB.Raw(`
		SELECT `+groupSelect+`,
		sum(order_amount) as order_amount
		FROM orders
		WHERE status= ?
		AND created_at BETWEEN ? AND ?
		GROUP BY date
		ORDER BY date
	`, OrderStatusSuccess, startTimestamp, endTimestamp).Scan(&orderStatistics).Error

	return orderStatistics, err
}
