-- SQL Server sample data: database shop (schemas dbo and sales). Batches end with GO (sqlcmd).
CREATE DATABASE shop;
GO
USE shop;
GO

CREATE TABLE dbo.users (
    id         BIGINT IDENTITY(1, 1) CONSTRAINT pk_users PRIMARY KEY,
    email      NVARCHAR(255) NOT NULL CONSTRAINT uq_users_email UNIQUE,
    name       NVARCHAR(100) NOT NULL,
    status     NVARCHAR(16) NOT NULL CONSTRAINT df_users_status DEFAULT N'active'
               CONSTRAINT chk_users_status CHECK (status IN (N'active', N'locked', N'pending')),
    balance    DECIMAL(10, 2) NOT NULL DEFAULT 0,
    token      UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    avatar     VARBINARY(MAX) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);
EXEC sp_addextendedproperty 'MS_Description', N'application users', 'SCHEMA', 'dbo', 'TABLE', 'users';

WITH seq AS (SELECT TOP 1000 ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b)
INSERT INTO dbo.users (email, name, status, balance, avatar, created_at)
SELECT CONCAT('user', n, '@example.com'),
       CONCAT(CHOOSE(1 + n % 4, 'Ada', 'Grace', 'Linus', 'Ken'), ' #', n),
       CHOOSE(1 + n % 5, 'active', 'active', 'active', 'locked', 'pending'),
       (n * 317 % 100000) / 100.0,
       CASE WHEN n <= 3 THEN 0x89504E470D0A1A0A END,
       DATEADD(HOUR, n * 7, '2026-01-01')
FROM seq;
GO

CREATE SCHEMA sales;
GO

-- 100k rows for paging, Count Rows and export.
CREATE TABLE sales.orders (
    id         BIGINT IDENTITY(1, 1) PRIMARY KEY,
    user_id    BIGINT NOT NULL CONSTRAINT fk_orders_user REFERENCES dbo.users (id) ON DELETE CASCADE,
    total      DECIMAL(12, 2) NOT NULL,
    status     NVARCHAR(16) NOT NULL,
    note       NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);
CREATE INDEX idx_orders_created ON sales.orders (created_at);

WITH seq AS (SELECT TOP 100000 ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b)
INSERT INTO sales.orders (user_id, total, status, note, created_at)
SELECT 1 + n % 1000, (n * 731 % 100000) / 100.0,
       CHOOSE(1 + n % 4, 'paid', 'shipped', 'pending', 'refunded'),
       CASE WHEN n % 50 = 0 THEN N'gift wrap' END,
       DATEADD(HOUR, n, '2026-01-01')
FROM seq;
GO

CREATE VIEW sales.paid_orders AS SELECT * FROM sales.orders WHERE status = 'paid';
GO

CREATE PROCEDURE dbo.add_balance @user BIGINT, @amount DECIMAL(10, 2) AS
BEGIN
    UPDATE dbo.users SET balance = balance + @amount WHERE id = @user;
END;
GO
