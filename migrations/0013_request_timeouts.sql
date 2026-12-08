-- Keep the existing status constraint while distinguishing pickup timeouts from execution failures.
ALTER TABLE requests ADD COLUMN timed_out_at INTEGER;

UPDATE requests SET timed_out_at=updated
WHERE status='failed' AND automatic_wakes>=3
AND result='Dot 在三次自动唤醒后仍未领取，任务已超时。';
