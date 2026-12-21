# NightmareCourt

Plugin hỗ trợ tổ chức phiên tòa trên Paper 1.20.6, Java 21.

## Build
```bash
gradle --no-daemon -p court clean build
```

JAR: `court/build/libs/NightmareCourt-0.2.0.jar`

## Quyền Owner
- Khuyến nghị điền UUID của Owner vào `plugins/NightmareCourt/config.yml` (`owner-uuid`).
- Nếu để trống, chỉ người được cấp `nightmarecourt.owner` qua LuckPerms mới có quyền quản lý; quyền này mặc định bị tắt.

## Lệnh
- `/court open <tên vụ việc>` mở phiên tòa (Owner).
- `/court invite <người chơi>` cho phép người chơi phát biểu (Owner).
- `/court join` tham dự phiên tòa.
- `/court report <người bị tố cáo> <nội dung>` gửi tố cáo.
- `/court speak <nội dung>` phát biểu khi được Owner mời.
- `/court evidence <nội dung>` nộp mô tả bằng chứng.
- `/court note <nội dung>` ghi chú diễn biến (Owner).
- `/court verdict <nội dung>` ghi nhận phán quyết của Owner.
- `/court status` xem trạng thái phiên tòa.
- `/court close` kết thúc phiên tòa (Owner).

## Nguyên tắc
Plugin chỉ thông báo, quản lý phiên, ghi nhận tố cáo/phát biểu/bằng chứng/ghi chú/phán quyết. Không tự kết tội, trừ tiền, thu hồi vật phẩm, ban, kick hoặc thi hành hình phạt. Owner là người quyết định mọi việc.

Hồ sơ được lưu tại `plugins/NightmareCourt/records.yml`.
