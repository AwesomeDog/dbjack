-- MySQL sample data: database shop (+ analytics).
SET SESSION cte_max_recursion_depth = 1000000;

CREATE TABLE users (
    id         BIGINT AUTO_INCREMENT PRIMARY KEY,
    email      VARCHAR(255) NOT NULL UNIQUE,
    name       VARCHAR(100) NOT NULL,
    status     ENUM ('active', 'locked', 'pending') NOT NULL DEFAULT 'active' COMMENT 'account state',
    balance    DECIMAL(10, 2) NOT NULL DEFAULT 0,
    profile    JSON NULL,
    avatar     BLOB NULL COMMENT 'PNG image',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_users_balance CHECK (balance >= 0)
) COMMENT 'application users';

INSERT INTO users (email, name, status, balance, profile, avatar, created_at)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1000)
SELECT CONCAT('user', n, '@example.com'),
       CONCAT(ELT(1 + n % 8, 'Ada', 'Grace', 'Linus', 'Alan', 'Margaret', 'Ken', 'Barbara', 'Dennis'), ' #', n),
       ELT(1 + n % 5, 'active', 'active', 'active', 'locked', 'pending'),
       ROUND(n * 3.17 % 1000, 2),
       IF(n % 4 = 0, NULL, JSON_OBJECT('lang', ELT(1 + n % 3, 'en', 'zh', 'de'), 'vip', n % 10 = 0, 'tags', JSON_ARRAY('a', n % 7))),
       IF(n <= 3, FROM_BASE64('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), NULL),
       TIMESTAMP('2026-01-01') + INTERVAL n * 7 HOUR
FROM seq;

CREATE TABLE products (
    id    INT AUTO_INCREMENT PRIMARY KEY,
    sku   VARCHAR(32) NOT NULL UNIQUE,
    title VARCHAR(200) NOT NULL,
    price DECIMAL(10, 2) NOT NULL,
    stock INT NOT NULL DEFAULT 0,
    attrs JSON NULL
);

INSERT INTO products (sku, title, price, stock, attrs)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 200)
SELECT CONCAT('SKU-', 10000 + n),
       CONCAT(ELT(1 + n % 6, 'Keyboard', 'Mouse', 'Monitor', 'Laptop Stand', 'Headphones', 'Webcam'), ' v', n),
       ROUND(9.9 + n * 1.37, 2), n * 13 % 500,
       IF(n % 3 = 0, NULL, JSON_OBJECT('color', ELT(1 + n % 3, 'black', 'white', 'gray'), 'weight', n * 10))
FROM seq;

-- 100k rows for paging, Count Rows and export.
CREATE TABLE orders (
    id         BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id    BIGINT NOT NULL,
    total      DECIMAL(12, 2) NOT NULL,
    status     VARCHAR(16) NOT NULL,
    note       MEDIUMTEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    INDEX idx_orders_created (created_at),
    INDEX idx_orders_status (status)
);

INSERT INTO orders (user_id, total, status, note, created_at)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 100000)
SELECT 1 + n % 1000,
       ROUND(n * 7.31 % 1000, 2),
       ELT(1 + n % 4, 'paid', 'shipped', 'pending', 'refunded'),
       IF(n % 5 = 0, 'gift wrap', NULL),
       TIMESTAMP('2026-01-01') + INTERVAL n * 5 MINUTE
FROM seq;

-- A value larger than the 64 KB cell preview.
UPDATE orders SET note = REPEAT('A very long note. ', 8000) WHERE id = 1;

CREATE TABLE order_items (
    order_id   BIGINT NOT NULL,
    product_id INT NOT NULL,
    qty        INT NOT NULL,
    price      DECIMAL(10, 2) NOT NULL,
    PRIMARY KEY (order_id, product_id)
);

INSERT INTO order_items (order_id, product_id, qty, price)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 20000)
SELECT n, 1 + n % 200, 1 + n % 3, ROUND(9.9 + (n % 200) * 1.37, 2) FROM seq
UNION ALL
SELECT n, 1 + (n + 50) % 200, 1, ROUND(9.9 + ((n + 50) % 200) * 1.37, 2) FROM seq;

-- No primary or unique key: rows are located by all columns.
CREATE TABLE audit_log (
    actor  VARCHAR(64) NOT NULL,
    action VARCHAR(32) NOT NULL,
    detail JSON NULL,
    at     DATETIME NOT NULL
);

INSERT INTO audit_log (actor, action, detail, at)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 500)
SELECT ELT(1 + n % 3, 'ada', 'grace', 'system'), ELT(1 + n % 4, 'login', 'update', 'delete', 'export'),
       JSON_OBJECT('ip', CONCAT('10.0.0.', n % 255)), TIMESTAMP('2026-06-01') + INTERVAL n MINUTE
FROM seq;

CREATE TABLE metrics (
    day   DATE NOT NULL,
    name  VARCHAR(32) NOT NULL,
    value DOUBLE NOT NULL,
    PRIMARY KEY (day, name)
) PARTITION BY RANGE (YEAR(day)) (
    PARTITION p2025 VALUES LESS THAN (2026),
    PARTITION p2026 VALUES LESS THAN (2027),
    PARTITION pmax VALUES LESS THAN MAXVALUE
);

INSERT INTO metrics (day, name, value)
WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 729)
SELECT DATE('2025-01-01') + INTERVAL n DAY, 'signups', n % 97 FROM seq;

CREATE VIEW v_active_users AS
SELECT id, email, name, balance FROM users WHERE status = 'active';

DELIMITER ;;

-- Two result sets.
CREATE PROCEDURE sp_order_report(IN p_status VARCHAR(16))
BEGIN
    SELECT status, COUNT(*) AS orders, SUM(total) AS revenue FROM orders GROUP BY status;
    SELECT * FROM orders WHERE status = p_status ORDER BY id LIMIT 10;
END;;

CREATE FUNCTION fn_user_total(p_user BIGINT) RETURNS DECIMAL(14, 2)
    READS SQL DATA
BEGIN
    RETURN (SELECT COALESCE(SUM(total), 0) FROM orders WHERE user_id = p_user);
END;;

CREATE TRIGGER trg_orders_note
    BEFORE INSERT ON orders
    FOR EACH ROW
BEGIN
    IF NEW.note IS NULL THEN
        SET NEW.note = 'created by trigger';
    END IF;
END;;

CREATE EVENT ev_purge_audit
    ON SCHEDULE EVERY 1 DAY
    DO DELETE FROM audit_log WHERE at < NOW() - INTERVAL 1 YEAR;;

DELIMITER ;

CREATE DATABASE analytics;

CREATE TABLE analytics.daily_stats (
    day     DATE PRIMARY KEY,
    orders  INT NOT NULL,
    revenue DECIMAL(14, 2) NOT NULL
);

INSERT INTO analytics.daily_stats
SELECT DATE(created_at), COUNT(*), SUM(total) FROM shop.orders GROUP BY DATE(created_at);
