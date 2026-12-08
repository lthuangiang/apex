-- #674 (DEC-421): signer lưu / đọc / xoá key Ondo trong ondo_accounts (POST /v1/ondo/keys, verify-sign, delete, sign).
-- 0070 tạo bảng nhưng chưa cấp quyền cho role drift_signer, nên dán key lỗi "permission denied" (test chạy bằng owner nên
-- không thấy). Cùng mức với api_keys (0002): SELECT, INSERT, UPDATE; không DELETE.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'drift_signer') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE ondo_accounts TO drift_signer;
  END IF;
END
$$;
