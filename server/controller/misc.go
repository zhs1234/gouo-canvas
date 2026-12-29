package controller

import (
	"encoding/json"
	"net/http"
	"net/url"
	"one-api/common"
	"one-api/common/config"
	"one-api/common/stmp"
	"one-api/common/telegram"
	"one-api/common/uploadlimit"
	"one-api/model"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
)

func GetStatus(c *gin.Context) {
	telegramBot := ""
	if telegram.TGEnabled {
		telegramBot = telegram.TGBot.User.Username
	}
	topup, topupPackages, topupCustom := gouoTopupStatus()
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"version":                    config.Version,
			"start_time":                 config.StartTime,
			"email_verification":         config.EmailVerificationEnabled,
			"email_service":              config.SMTPServer != "" && config.SMTPAccount != "" && config.SMTPToken != "",
			"gouo_cloud_library":         config.GouoCloudLibraryEnabled,
			"gouo_redemption_help":       config.GouoRedemptionHelp,
			"gouo_support_contact":       config.GouoSupportContact,
			"gouo_topup_url":             config.GouoTopupUrl,
			"gouo_online_topup":          topup,
			"gouo_topup_packages":        topupPackages,
			"gouo_topup_custom":          topupCustom,
			"gouo_notice":                config.GouoNotice,
			"gouo_canvas_enabled":        config.GouoCanvasEnabled,
			"gouo_agent_enabled":         config.GouoAgentEnabled,
			"gouo_skills_enabled":        config.GouoAgentEnabled && config.GouoSkillsEnabled,
			"gouo_skill_import":          config.GouoSkillImportEnabled,
			"gouo_skill_github_import":   config.GouoSkillGithubImport,
			"gouo_max_images":            config.GouoMaxImagesPerTask,
			"gouo_allow_low_moderation":  config.GouoAllowLowModeration,
			"gouo_balance_remind_points": config.GouoBalanceRemindPoints,
			"gouo_trash_retention_days":  config.GouoTrashRetentionDays,
			"gouo_max_upload_bytes":      config.GouoAssetMaxFileBytes,
			"gouo_max_request_bytes":     uploadlimit.RequestBytes(),
			"register_enabled":           config.RegisterEnabled && config.PasswordRegisterEnabled,
			"password_login":             config.PasswordLoginEnabled,
			"github_oauth":               config.GitHubOAuthEnabled,
			"github_client_id":           config.GitHubClientId,
			"oidc_auth":                  config.OIDCAuthEnabled,
			"lark_login":                 config.LarkAuthEnabled,
			"lark_client_id":             config.LarkClientId,
			"system_name":                config.SystemName,
			"logo":                       config.Logo,
			"language":                   config.Language,
			"footer_html":                config.Footer,
			"analytics_code":             config.AnalyticsCode,
			"wechat_qrcode":              config.WeChatAccountQRCodeImageURL,
			"wechat_login":               config.WeChatAuthEnabled,
			"server_address":             config.ServerAddress,
			"turnstile_check":            config.TurnstileCheckEnabled,
			"turnstile_site_key":         config.TurnstileSiteKey,
			"top_up_link":                config.TopUpLink,
			"chat_link":                  config.ChatLink,
			"quota_per_unit":             config.QuotaPerUnit,
			"display_in_currency":        config.DisplayInCurrencyEnabled,
			"telegram_bot":               telegramBot,
			"mj_notify_enabled":          config.MjNotifyEnabled,
			"chat_links":                 config.ChatLinks,
			"PaymentUSDRate":             config.PaymentUSDRate,
			"PaymentMinAmount":           config.PaymentMinAmount,
			"RechargeDiscount":           config.RechargeDiscount,
			"UserInvoiceMonth":           config.UserInvoiceMonth,
			"UptimeDomain":               config.UPTIMEKUMA_DOMAIN,
			"UptimePageName":             config.UPTIMEKUMA_STATUS_PAGE_NAME,
			"UptimeEnabled":              config.UPTIMEKUMA_ENABLE,
		},
	})
}

func GetNotice(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data":    config.GlobalOption.Get("Notice"),
	})
}

func GetAbout(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data":    config.GlobalOption.Get("About"),
	})
}

func GetHomePageContent(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data":    config.GlobalOption.Get("HomePageContent"),
	})
}

func SendEmailVerification(c *gin.Context) {
	email := c.Query("email")
	if err := common.Validate.Var(email, "required,email"); err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "无效的参数",
		})
		return
	}
	if config.EmailDomainRestrictionEnabled {
		allowed := false
		for _, domain := range config.EmailDomainWhitelist {
			if strings.HasSuffix(email, "@"+domain) {
				allowed = true
				break
			}
		}
		if !allowed {
			c.JSON(http.StatusOK, gin.H{
				"success": false,
				"message": "管理员启用了邮箱域名白名单，您的邮箱地址的域名不在白名单中",
			})
			return
		}
	}
	if model.IsEmailAlreadyTaken(email) {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "邮箱地址已被占用",
		})
		return
	}
	code := common.GenerateVerificationCode(6)
	common.RegisterVerificationCodeWithKey(email, code, common.EmailVerificationPurpose)
	err := stmp.SendVerificationCodeEmail(email, code)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": err.Error(),
		})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
	})
}

func SendPasswordResetEmail(c *gin.Context) {
	email := c.Query("email")
	if err := common.Validate.Var(email, "required,email"); err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "无效的参数",
		})
		return
	}

	user := &model.User{
		Email: email,
	}

	if err := user.FillUserByEmail(); err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "该邮箱地址未注册",
		})
		return
	}

	userName := user.DisplayName
	if userName == "" {
		userName = user.Username
	}

	code := common.GenerateVerificationCode(0)
	common.RegisterVerificationCodeWithKey(email, code, common.PasswordResetPurpose)
	err := stmp.SendPasswordResetEmail(userName, email, passwordResetLink(email, code))

	if err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": err.Error(),
		})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
	})
}

// passwordResetLink 对查询参数编码：邮箱中的 "+" 不编码会被浏览器解析成空格，导致重置失败。
// 路径有两段。前端资源必须从站点根引用，否则相对 ./assets 会落到 /user/assets，页面白屏。
func passwordResetLink(email, token string) string {
	return config.ServerAddress + "/user/reset?" + url.Values{"email": {email}, "token": {token}}.Encode()
}

type PasswordResetRequest struct {
	Email       string `json:"email"`
	Token       string `json:"token"`
	NewPassword string `json:"new_password"`
}

func ResetPassword(c *gin.Context) {
	var req PasswordResetRequest
	err := json.NewDecoder(c.Request.Body).Decode(&req)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "无效的参数",
		})
		return
	}

	if req.Email == "" || req.Token == "" || utf8.RuneCountInString(req.NewPassword) < 8 || utf8.RuneCountInString(req.NewPassword) > 20 {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "无效的参数",
		})
		return
	}
	if !common.VerifyCodeWithKey(req.Email, req.Token, common.PasswordResetPurpose) {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": "重置链接非法或已过期",
		})
		return
	}
	user := &model.User{Email: req.Email}
	if err := user.FillUserByEmail(); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "重置链接非法或已过期"})
		return
	}
	err = model.ResetUserPasswordByEmail(req.Email, req.NewPassword)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": err.Error(),
		})
		return
	}
	common.DeleteKey(req.Email, common.PasswordResetPurpose)
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
	})
}
