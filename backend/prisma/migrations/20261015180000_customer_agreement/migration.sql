-- Customer agreed to the booking terms (RapidFix is a platform; customer responsible for their belongings).
ALTER TABLE `bookings` ADD COLUMN `customerAgreedAt` DATETIME(3) NULL;
