package model

import (
	"crypto/rand"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/viper"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"one-api/common"
	"one-api/common/config"
	"one-api/common/logger"
	"one-api/common/utils"
)

var DB *gorm.DB

func SetupDB() {
	err := InitDB()
	if err != nil {
		logger.FatalLog("failed to initialize database: " + err.Error())
	}
	ChannelGroup.Load()
	GlobalUserGroupRatio.Load()
	config.RootUserEmail = GetRootUserEmail()
	NewModelOwnedBys()

	if viper.GetBool("batch_update_enabled") {
		config.BatchUpdateEnabled = true
		config.BatchUpdateInterval = utils.GetOrDefault("batch_update_interval", 5)
		logger.SysLog("batch update enabled with interval " + strconv.Itoa(config.BatchUpdateInterval) + "s")
		InitBatchUpdater()
	}
}

func createRootAccountIfNeed() error {
	var user User
	err := DB.Select("id").First(&user).Error
	if err == nil {
		return nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}

	// 一键部署使用独立的只读密钥文件。已存在的账号不会在重启时重置。
	username, password := "root", ""
	if file, ok := os.LookupEnv("GOUO_INITIAL_ROOT_PASSWORD_FILE"); ok {
		username = os.Getenv("GOUO_INITIAL_ADMIN")
		if !regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_-]{2,11}$`).MatchString(username) {
			return errors.New("初始管理员用户名无效")
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return fmt.Errorf("读取初始管理员密码失败: %w", err)
		}
		password = strings.TrimRight(string(data), "\r\n")
		chars := make(map[rune]bool)
		for _, ch := range password {
			chars[ch] = true
		}
		if !regexp.MustCompile("^[!-~]{16,20}$").MatchString(password) || len(chars) < 6 {
			return errors.New("初始密码需为 16–20 位可打印英文字符，不含空格，至少 6 种不同字符")
		}
	} else {
		// 手动部署不再使用统一口令。只允许新建，避免覆盖已有凭据或跟随符号链接。
		password = rand.Text()[:20]
		const path = ".gouo-initial-password"
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return fmt.Errorf("无法创建初始密码文件，请检查工作目录权限和旧安装数据: %w", err)
		}
		_, err = file.WriteString(password + "\n")
		if err == nil {
			err = file.Sync()
		}
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return fmt.Errorf("无法保存初始密码: %w", err)
		}
	}
	hashedPassword, err := common.Password2Hash(password)
	if err != nil {
		return err
	}
	rootUser := User{
		Username:    username,
		Password:    hashedPassword,
		Role:        config.RoleRootUser,
		Status:      config.UserStatusEnabled,
		DisplayName: "Root User",
		AccessToken: utils.GetUUID(),
		Quota:       100000000,
	}
	return DB.Create(&rootUser).Error
}

func chooseDB() (*gorm.DB, error) {
	if viper.IsSet("sql_dsn") {
		dsn := viper.GetString("sql_dsn")
		localTimezone := utils.GetLocalTimezone()
		if strings.HasPrefix(dsn, "postgres://") {
			// Use PostgreSQL
			logger.SysLog("using PostgreSQL as database")
			common.UsingPostgreSQL = true
			dsn = dsnAddArg(dsn, "timezone", localTimezone)

			return gorm.Open(postgres.New(postgres.Config{
				DSN:                  dsn,
				PreferSimpleProtocol: true, // disables implicit prepared statement usage
			}), &gorm.Config{
				PrepareStmt: true, // precompile SQL
			})

		}
		// Use MySQL
		logger.SysLog("using MySQL as database")
		// mysql 时区设置
		dsn = dsnAddArg(dsn, "loc", localTimezone)
		// dsn = dsnAddArg(dsn, "parseTime", "true")
		return gorm.Open(mysql.Open(dsn), &gorm.Config{
			PrepareStmt: true, // precompile SQL
		})
	}
	// Use SQLite
	logger.SysLog("SQL_DSN not set, using SQLite as database")
	common.UsingSQLite = true
	config := fmt.Sprintf("?_busy_timeout=%d", utils.GetOrDefault("sqlite_busy_timeout", 3000))
	return gorm.Open(sqlite.Open(viper.GetString("sqlite_path")+config), &gorm.Config{
		PrepareStmt: true, // precompile SQL
	})
}

func InitDB() (err error) {
	db, err := chooseDB()
	if err == nil {
		if config.Debug {
			db = db.Debug()
		}
		DB = db
		sqlDB, err := DB.DB()
		if err != nil {
			return err
		}

		sqlDB.SetMaxIdleConns(utils.GetOrDefault("SQL_MAX_IDLE_CONNS", 100))
		sqlDB.SetMaxOpenConns(utils.GetOrDefault("SQL_MAX_OPEN_CONNS", 1000))
		sqlDB.SetConnMaxLifetime(time.Second * time.Duration(utils.GetOrDefault("SQL_MAX_LIFETIME", 60)))

		if !config.IsMasterNode {
			return nil
		}
		logger.SysLog("database migration started")

		migrationBefore(DB)

		err = db.AutoMigrate(&Channel{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Token{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&User{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Option{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Redemption{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Log{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&TelegramMenu{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Price{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Midjourney{})
		if err != nil {
			return err
		}

		err = db.AutoMigrate(&Payment{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Order{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Task{})
		if err != nil {
			return err
		}
		err = db.AutoMigrate(&Statistics{})
		if err != nil {
			return err
		}

		err = db.AutoMigrate(&UserGroup{})
		if err != nil {
			return err
		}

		err = db.AutoMigrate(&ModelOwnedBy{})
		if err != nil {
			return err
		}

		err = db.AutoMigrate(&ModelInfo{})
		if err != nil {
			return err
		}

		err = DB.AutoMigrate(&WebAuthnCredential{})
		if err != nil {
			return err
		}

		err = DB.AutoMigrate(&GouoTask{}, &GouoAsset{}, &GouoPendingFile{}, &GouoTaskAsset{}, &GouoFavoriteCollection{}, &GouoFavoriteItem{}, &GouoStorageQuota{}, &GouoImageCharge{}, &GouoDocument{})
		if err != nil {
			return err
		}

		if config.UserInvoiceMonth {
			err = db.AutoMigrate(&StatisticsMonthGeneratedHistory{})
			if err != nil {
				return err
			}

			err = db.AutoMigrate(&StatisticsMonth{})
			if err != nil {
				return err
			}
		}

		if err := migrationAfter(DB); err != nil {
			return err
		}

		logger.SysLog("database migrated")
		if err := createRootAccountIfNeed(); err != nil {
			return err
		}
		return initServerAddress()
	} else {
		logger.FatalLog(err)
	}
	return err
}

// 安装向导只补齐缺失的站点地址，重启或重试时保留管理员的修改。
func initServerAddress() error {
	address := strings.TrimRight(os.Getenv("GOUO_INITIAL_SERVER_ADDRESS"), "/")
	if address == "" {
		return nil
	}
	u, err := url.Parse(address)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("初始站点地址无效")
	}
	return DB.Where(&Option{Key: "ServerAddress"}).Attrs(Option{Value: address}).FirstOrCreate(&Option{}).Error
}

// func MigrateDB(db *gorm.DB) error {
// 	if DB.Migrator().HasConstraint(&Price{}, "model") {
// 		fmt.Println("----Price model has constraint----")
// 		// 如果是主键，移除主键约束
// 		err := db.Migrator().DropConstraint(&Price{}, "model")
// 		if err != nil {
// 			return err
// 		}
// 		// 修改字段长度
// 		err = db.Migrator().AlterColumn(&Price{}, "model")
// 		if err != nil {
// 			return err
// 		}
// 	}

// 	return nil
// }

func CloseDB() error {
	sqlDB, err := DB.DB()
	if err != nil {
		return err
	}
	err = sqlDB.Close()
	return err
}

func dsnAddArg(dsn string, arg string, value string) string {
	// 如果是MySQL 需要转义
	if !common.UsingPostgreSQL {
		value = url.QueryEscape(value)
	}

	if !strings.Contains(dsn, arg+"=") {
		if strings.Contains(dsn, "?") {
			dsn += "&" + arg + "=" + value
		} else {
			dsn += "?" + arg + "=" + value
		}
	}
	return dsn
}
