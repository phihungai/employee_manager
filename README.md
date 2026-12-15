# Canteen Employee Manager

Hệ thống quản lý nhân viên, ca làm, chấm công và đối soát lương cho căn tin bệnh viện.

## Công nghệ
- Frontend: React 19 + Vite
- Backend: Node.js + Express 5
- Database: SQLite qua `node:sqlite`

## Chạy local
Yêu cầu Node.js phiên bản hỗ trợ `node:sqlite`.

```bash
npm install
npm run dev
```

Mở terminal thứ hai:

```bash
npm start
```

Frontend mặc định: http://localhost:5173; API: http://localhost:3000.

## Hai nhóm nhân sự
- `monthly_agreed`: lương tháng theo số ngày làm đã thỏa thuận.
- `parttime_hourly`: tính theo giờ thực tế và đơn giá giờ.

## Trước khi triển khai thật
Không dùng PIN demo hoặc secret mặc định. Cấu hình `AUTH_SECRET` và `QR_SECRET` ngẫu nhiên qua biến môi trường; bật HTTPS; bổ sung giới hạn thử PIN, sao lưu database và kiểm thử phân quyền kiosk. Không commit database thật, WAL/SHM hoặc `node_modules`. Cần kiểm thử lại quy tắc tính lương với chủ căn tin trước khi chốt lương thực tế.
