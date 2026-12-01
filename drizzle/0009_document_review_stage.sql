CREATE TABLE `app_settings` (
	`key` varchar(64) NOT NULL,
	`value` varchar(255) NOT NULL,
	`updated_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_by_user_id` varchar(36),
	CONSTRAINT `app_settings_key` PRIMARY KEY(`key`)
);
--> statement-breakpoint
ALTER TABLE `admission_processings` MODIFY COLUMN `status` varchar(32) NOT NULL DEFAULT 'pendiente';
--> statement-breakpoint
ALTER TABLE `app_settings` ADD CONSTRAINT `app_settings_updated_by_user_id_user_id_fk` FOREIGN KEY (`updated_by_user_id`) REFERENCES `user`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER `app_settings_audit_insert` AFTER INSERT ON `app_settings`
FOR EACH ROW
CALL `append_database_audit_event`('app_settings', 'INSERT', NEW.`key`, NULL,
	JSON_OBJECT('key', NEW.`key`, 'value', NEW.`value`, 'updatedAt', NEW.updated_at, 'updatedByUserId', NEW.updated_by_user_id));
--> statement-breakpoint
CREATE TRIGGER `app_settings_audit_update` AFTER UPDATE ON `app_settings`
FOR EACH ROW
CALL `append_database_audit_event`('app_settings', 'UPDATE', NEW.`key`,
	JSON_OBJECT('key', OLD.`key`, 'value', OLD.`value`, 'updatedAt', OLD.updated_at, 'updatedByUserId', OLD.updated_by_user_id),
	JSON_OBJECT('key', NEW.`key`, 'value', NEW.`value`, 'updatedAt', NEW.updated_at, 'updatedByUserId', NEW.updated_by_user_id));
--> statement-breakpoint
INSERT INTO `app_settings` (`key`, `value`) VALUES ('review_flow_mode', 'flexible')
ON DUPLICATE KEY UPDATE `value` = `value`;