package model

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"one-api/common"
	"one-api/common/config"
)

func TestInitialRootSecret(t *testing.T) {
	old := DB
	t.Cleanup(func() { DB = old })
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	pool, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, pool.Close()) })
	DB = db
	file := filepath.Join(t.TempDir(), "secret")
	t.Setenv("GOUO_INITIAL_ROOT_PASSWORD_FILE", file)
	t.Setenv("GOUO_INITIAL_ADMIN", "shawn_admin")
	require.NoError(t, db.AutoMigrate(&User{}))
	require.Error(t, createRootAccountIfNeed())
	require.NoError(t, os.WriteFile(file, []byte("short"), 0600))
	require.Error(t, createRootAccountIfNeed())
	const password = "test-credential-1234"
	require.NoError(t, os.WriteFile(file, []byte(password+"\n"), 0600))
	t.Setenv("GOUO_INITIAL_ADMIN", "bad/name")
	require.Error(t, createRootAccountIfNeed())
	t.Setenv("GOUO_INITIAL_ADMIN", "shawn_admin")
	require.NoError(t, createRootAccountIfNeed())
	require.NoError(t, os.Remove(file))
	require.NoError(t, createRootAccountIfNeed())
	var users []User
	require.NoError(t, db.Find(&users).Error)
	require.Len(t, users, 1)
	require.Equal(t, "shawn_admin", users[0].Username)
	require.Equal(t, config.RoleRootUser, users[0].Role)
	require.True(t, common.ValidatePasswordAndHash(password, users[0].Password))
}

func TestInitialServerAddress(t *testing.T) {
	old := DB
	t.Cleanup(func() { DB = old })
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	pool, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, pool.Close()) })
	DB = db
	require.NoError(t, db.AutoMigrate(&Option{}))
	t.Setenv("GOUO_INITIAL_SERVER_ADDRESS", "")
	require.NoError(t, initServerAddress())
	t.Setenv("GOUO_INITIAL_SERVER_ADDRESS", "https://example.org/path")
	require.Error(t, initServerAddress())
	t.Setenv("GOUO_INITIAL_SERVER_ADDRESS", "https://canvas.example.org/")
	require.NoError(t, initServerAddress())
	option, err := GetOption("ServerAddress")
	require.NoError(t, err)
	require.Equal(t, "https://canvas.example.org", option.Value)
	option.Value = "https://changed.example.org"
	require.NoError(t, db.Save(&option).Error)
	require.NoError(t, initServerAddress())
	option, err = GetOption("ServerAddress")
	require.NoError(t, err)
	require.Equal(t, "https://changed.example.org", option.Value)
}
