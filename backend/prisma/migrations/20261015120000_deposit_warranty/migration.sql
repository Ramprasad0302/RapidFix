-- Security deposit, 10-day warranty repairs, start code and completion photos.
-- One column per statement so the start-up upgrade (applyIdempotent) can skip each one already present.
ALTER TABLE `bookings` ADD COLUMN `completionPhotos` JSON NULL;
ALTER TABLE `bookings` ADD COLUMN `startCode` VARCHAR(4) NULL;
ALTER TABLE `bookings` ADD COLUMN `startCodeAttempts` INTEGER NOT NULL DEFAULT 0;
ALTER TABLE `bookings` ADD COLUMN `warrantyDeadline` DATETIME(3) NULL;
ALTER TABLE `bookings` ADD COLUMN `warrantyOfId` CHAR(36) NULL;
ALTER TABLE `bookings` ADD COLUMN `warrantyPenalty` INTEGER NULL;
ALTER TABLE `bookings` ADD COLUMN `warrantyReassigned` BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE `bookings` ADD COLUMN `warrantyTechnicianId` CHAR(36) NULL;
-- AlterTable
ALTER TABLE `technicians` ADD COLUMN `depositBalance` INTEGER NOT NULL DEFAULT 0;
-- CreateTable
CREATE TABLE `deposit_transactions` (
    `id` CHAR(36) NOT NULL,
    `technicianId` CHAR(36) NOT NULL,
    `type` VARCHAR(20) NOT NULL,
    `amount` INTEGER NOT NULL,
    `balanceAfter` INTEGER NOT NULL,
    `description` VARCHAR(255) NOT NULL,
    `bookingId` CHAR(36) NULL,
    `razorpayPaymentId` VARCHAR(64) NULL,
    `idempotencyKey` VARCHAR(128) NOT NULL,
    `createdById` CHAR(36) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `deposit_transactions_idempotencyKey_key`(`idempotencyKey`),
    INDEX `deposit_transactions_technicianId_createdAt_idx`(`technicianId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
-- CreateIndex
CREATE INDEX `bookings_warrantyOfId_idx` ON `bookings`(`warrantyOfId`);
-- CreateIndex
CREATE INDEX `bookings_warrantyDeadline_idx` ON `bookings`(`warrantyDeadline`);
-- AddForeignKey
ALTER TABLE `bookings` ADD CONSTRAINT `bookings_warrantyOfId_fkey` FOREIGN KEY (`warrantyOfId`) REFERENCES `bookings`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE `deposit_transactions` ADD CONSTRAINT `deposit_transactions_technicianId_fkey` FOREIGN KEY (`technicianId`) REFERENCES `technicians`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
