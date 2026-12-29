package model

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"one-api/common/config"
	"one-api/common/logger"

	"gorm.io/gorm"
)

// 删除记录与待清理文件一起提交，文件系统错误或服务重启后可以继续清理。
type GouoPendingFile struct {
	ID          string `gorm:"type:char(32);primaryKey"`
	UserID      int    `gorm:"index"`
	StoragePath string `gorm:"type:varchar(500)"`
}

// GouoTrashRetention 回收站保留期：作品、画布、会话和收藏夹删除后保留到期再彻底清除，已删除账号的云端数据同样如此。
// 天数在后台“光构设置”配置，默认 3 天
func GouoTrashRetention() time.Duration {
	return time.Duration(config.GouoTrashRetentionDays) * 24 * time.Hour
}

// PurgeGouoTrash 清除超过保留期的回收站内容，以及因此不再被引用的图片文件。
func PurgeGouoTrash(now time.Time) error {
	cutoff := now.Add(-GouoTrashRetention()).UnixMilli()
	var deletedUsers []int
	if err := DB.Unscoped().Model(&User{}).Where("deleted_at IS NOT NULL AND deleted_at < ?", now.Add(-GouoTrashRetention())).Pluck("id", &deletedUsers).Error; err != nil {
		return err
	}
	deleted := map[int]bool{}
	for _, id := range deletedUsers {
		deleted[id] = true
	}
	users := map[int]bool{}
	for _, model := range []any{&GouoTask{}, &GouoDocument{}, &GouoFavoriteCollection{}} {
		var ids []int
		if err := DB.Model(model).Where("hidden_at > 0 AND hidden_at < ?", cutoff).Distinct("user_id").Pluck("user_id", &ids).Error; err != nil {
			return err
		}
		for _, id := range ids {
			users[id] = true
		}
	}
	var pending []int
	if err := DB.Model(&GouoPendingFile{}).Distinct("user_id").Pluck("user_id", &pending).Error; err != nil {
		return err
	}
	for _, id := range pending {
		users[id] = true
	}
	orphanUsers, err := gouoOrphanAssetUsers(cutoff)
	if err != nil {
		return err
	}
	for _, id := range orphanUsers {
		users[id] = true
	}
	for _, id := range deletedUsers {
		for _, model := range []any{&GouoTask{}, &GouoAsset{}, &GouoDocument{}, &GouoFavoriteCollection{}} {
			var count int64
			if err := DB.Model(model).Where("user_id = ?", id).Count(&count).Error; err != nil {
				return err
			}
			if count > 0 {
				users[id] = true
				break
			}
		}
	}
	root, err := filepath.Abs(config.GouoAssetDir)
	if err != nil {
		return err
	}
	// 单个账号出错不影响其他账号的清理，最后返回第一个错误
	var firstErr error
	for userID := range users {
		if err := purgeGouoUserTrash(userID, cutoff, deleted[userID], root); err != nil {
			logger.SysError(fmt.Sprintf("清理用户 %d 的云端回收站失败: %s", userID, err.Error()))
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

// 没有挂在任何作品上的旧图片（从画布或会话里删掉的、上传后没用上的）也要清理，否则一直占着空间，而用户看不到也删不掉。
// 文档引用存在 JSON 列里查询排除不了，这里先比对一遍：旧图片都被文档引用的账号清理了也删不掉什么，不必每次都加锁整套扫描
func gouoOrphanAssetUsers(cutoff int64) ([]int, error) {
	orphans := func() *gorm.DB {
		return DB.Model(&GouoAsset{}).Where("updated_at < ?", cutoff).
			Where("NOT EXISTS (SELECT 1 FROM gouo_task_assets WHERE gouo_task_assets.asset_id = gouo_assets.id)")
	}
	// 先只取账号，再逐个账号读图片 ID，内存占用只和单个账号的图片数有关
	var candidates []int
	if err := orphans().Distinct("user_id").Pluck("user_id", &candidates).Error; err != nil {
		return nil, err
	}
	var users []int
	for _, userID := range candidates {
		var ids []string
		if err := orphans().Where("user_id = ?", userID).Pluck("id", &ids).Error; err != nil {
			return nil, err
		}
		var docs []GouoDocument
		if err := DB.Select("asset_ids").Where("user_id = ?", userID).Find(&docs).Error; err != nil {
			return nil, err
		}
		referenced := map[string]bool{}
		for _, doc := range docs {
			for _, id := range doc.AssetIDs {
				referenced[id] = true
			}
		}
		for _, id := range ids {
			if !referenced[id] {
				users = append(users, userID)
				break
			}
		}
	}
	return users, nil
}

// purgeGouoUserTrash 删除一个账号过期的回收站记录及不再被引用的图片文件；all 表示账号已删除，清除全部云端数据。
func purgeGouoUserTrash(userID int, cutoff int64, all bool, root string) error {
	// 与上传共用锁，删除文件也在锁内完成：否则锁释放后同一张图重新上传会写入新记录，随后文件被删掉
	defer lockGouoAssets(userID)()
	err := DB.Transaction(func(tx *gorm.DB) error {
		// 与作品、文档保存一样先锁用户行，清理期间新增的图片引用会等清理结束后再确认归属；
		// 必须是第一条语句，MySQL 的一致性快照才会在拿到锁之后建立。已删除账号也要锁，用 Unscoped
		if err := tx.Unscoped().Model(&User{}).Where("id = ?", userID).UpdateColumn("quota", gorm.Expr("quota")).Error; err != nil {
			return err
		}
		if all {
			// 扫描到加锁之间账号可能已恢复，不能沿用之前的删除状态。
			var count int64
			if err := tx.Unscoped().Model(&User{}).Where("id = ? AND deleted_at < ?", userID, time.UnixMilli(cutoff)).Count(&count).Error; err != nil {
				return err
			}
			all = count == 1
		}
		expired := func(model any) *gorm.DB {
			query := tx.Model(model).Where("user_id = ?", userID)
			if !all {
				query = query.Where("hidden_at > 0 AND hidden_at < ?", cutoff)
			}
			return query
		}
		var taskIDs []string
		if err := expired(&GouoTask{}).Pluck("id", &taskIDs).Error; err != nil {
			return err
		}
		for start := 0; start < len(taskIDs); start += 500 {
			batch := taskIDs[start:min(start+500, len(taskIDs))]
			if err := tx.Where("task_id IN ?", batch).Delete(&GouoTaskAsset{}).Error; err != nil {
				return err
			}
			if err := tx.Where("user_id = ? AND task_id IN ?", userID, batch).Delete(&GouoFavoriteItem{}).Error; err != nil {
				return err
			}
			if err := tx.Where("id IN ?", batch).Delete(&GouoTask{}).Error; err != nil {
				return err
			}
		}
		if err := expired(&GouoDocument{}).Delete(&GouoDocument{}).Error; err != nil {
			return err
		}
		var collectionIDs []string
		if err := expired(&GouoFavoriteCollection{}).Pluck("id", &collectionIDs).Error; err != nil {
			return err
		}
		// 分批删除，避免超过数据库占位符数量上限
		for start := 0; start < len(collectionIDs); start += 500 {
			batch := collectionIDs[start:min(start+500, len(collectionIDs))]
			if err := tx.Where("user_id = ? AND collection_id IN ?", userID, batch).Delete(&GouoFavoriteItem{}).Error; err != nil {
				return err
			}
			if err := tx.Where("user_id = ? AND id IN ?", userID, batch).Delete(&GouoFavoriteCollection{}).Error; err != nil {
				return err
			}
		}
		if all {
			if err := tx.Where("user_id = ?", userID).Delete(&GouoStorageQuota{}).Error; err != nil {
				return err
			}
		}

		// 剩余作品和文档仍引用的图片保留；刚上传或刚被去重复用、尚未关联的图片在保留期内也保留。
		referenced := map[string]bool{}
		var linked []string
		if err := tx.Model(&GouoTaskAsset{}).Joins("JOIN gouo_tasks ON gouo_tasks.id = gouo_task_assets.task_id").Where("gouo_tasks.user_id = ?", userID).Distinct("gouo_task_assets.asset_id").Pluck("gouo_task_assets.asset_id", &linked).Error; err != nil {
			return err
		}
		for _, id := range linked {
			referenced[id] = true
		}
		var docs []GouoDocument
		if err := tx.Select("asset_ids").Where("user_id = ?", userID).Find(&docs).Error; err != nil {
			return err
		}
		for _, doc := range docs {
			for _, id := range doc.AssetIDs {
				referenced[id] = true
			}
		}
		assets := tx.Where("user_id = ?", userID)
		if !all {
			assets = assets.Where("updated_at < ?", cutoff)
		}
		var candidates []GouoAsset
		if err := assets.Select("id", "storage_path").Find(&candidates).Error; err != nil {
			return err
		}
		var assetIDs []string
		pathByID := map[string]string{}
		for _, asset := range candidates {
			if referenced[asset.ID] {
				continue
			}
			assetIDs = append(assetIDs, asset.ID)
			pathByID[asset.ID] = asset.StoragePath
		}
		for start := 0; start < len(assetIDs); start += 500 {
			batch := assetIDs[start:min(start+500, len(assetIDs))]
			// 删除时再按时间过滤，期间被重新上传或去重复用的图片不删
			query := tx.Where("user_id = ? AND id IN ?", userID, batch)
			if !all {
				query = query.Where("updated_at < ?", cutoff)
			}
			if err := query.Delete(&GouoAsset{}).Error; err != nil {
				return err
			}
			// 只删实际删掉记录的文件，被保留的记录仍要能读到图片
			var kept []string
			if err := tx.Model(&GouoAsset{}).Where("user_id = ? AND id IN ?", userID, batch).Pluck("id", &kept).Error; err != nil {
				return err
			}
			for _, id := range kept {
				delete(pathByID, id)
			}
		}
		if len(pathByID) == 0 {
			return nil
		}
		files := make([]GouoPendingFile, 0, len(pathByID))
		for id, path := range pathByID {
			files = append(files, GouoPendingFile{ID: id, UserID: userID, StoragePath: path})
		}
		return tx.CreateInBatches(&files, 250).Error
	})
	if err != nil {
		return err
	}
	return removePendingGouoFiles(userID, root)
}

// 提交之后重新锁住账号，跳过期间又被上传的同路径图片。未完成的记录下次继续处理。
func removePendingGouoFiles(userID int, root string) error {
	var firstErr error
	var cursor string
	for {
		var batch []GouoPendingFile
		err := DB.Transaction(func(tx *gorm.DB) error {
			if err := tx.Unscoped().Model(&User{}).Where("id = ?", userID).UpdateColumn("quota", gorm.Expr("quota")).Error; err != nil {
				return err
			}
			if err := tx.Where("user_id = ? AND id > ?", userID, cursor).Order("id").Limit(250).Find(&batch).Error; err != nil || len(batch) == 0 {
				return err
			}
			paths := make([]string, 0, len(batch))
			for _, file := range batch {
				paths = append(paths, file.StoragePath)
			}
			var live []string
			if err := tx.Model(&GouoAsset{}).Where("user_id = ? AND storage_path IN ?", userID, paths).Pluck("storage_path", &live).Error; err != nil {
				return err
			}
			keep := make(map[string]bool, len(live))
			for _, path := range live {
				keep[path] = true
			}
			dir, err := os.OpenRoot(root)
			if err != nil {
				return err
			}
			defer dir.Close()
			done := make([]string, 0, len(batch))
			for _, file := range batch {
				if !keep[file.StoragePath] {
					if err := dir.Remove(file.StoragePath); err != nil && !errors.Is(err, os.ErrNotExist) {
						if firstErr == nil {
							firstErr = err
						}
						continue
					}
				}
				done = append(done, file.ID)
			}
			if len(done) == 0 {
				return nil
			}
			return tx.Where("user_id = ? AND id IN ?", userID, done).Delete(&GouoPendingFile{}).Error
		})
		if err != nil {
			return err
		}
		if len(batch) < 250 {
			return firstErr
		}
		cursor = batch[len(batch)-1].ID
	}
}
