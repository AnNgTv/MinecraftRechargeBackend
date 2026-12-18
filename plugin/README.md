# NightmareDelivery Plugin

Paper 1.20.6 / Java 21. Kết nối backend Nightmare TCYT.

## Build
Dùng Maven:
```bash
mvn -B clean package
```
JAR: `target/NightmareDelivery-0.3.0.jar`

## Cài đặt
1. Cài Vault và plugin Economy tương thích Vault.
2. Cài JAR vào thư mục `plugins/`.
3. Điền Backend URL và cùng giá trị `PLUGIN_SHARED_KEY` trong `config.yml`.
4. Backend cần có `OWNER_USERNAMES` (hoặc `NEWS_OWNER_USERNAMES`) chứa tài khoản Owner.
5. Nếu muốn tự động đồng bộ tag hiển thị, bật RCON và cài LuckPerms. Plugin vẫn kiểm tra quyền Shipper trực tiếp với backend và đồng bộ permission khi người chơi vào game/định kỳ.

## Lệnh người chơi
- `/shipper apply <lý do>`: gửi đơn xin làm Shipper.
- `/shipper status`: xem trạng thái xét duyệt.
- `/shipper queue`: xem đơn chờ, chỉ dùng khi đã được Owner duyệt.
- `/shipper nhan <id>`: nhận đơn.
- `/shipper giao <id>`: giao đơn đã nhận.
- `/giaohang <người_nhận> <direct|automatic> [tip]`: ký gửi vật phẩm và tạo đơn.
- `/giaohang xacnhan <id>`: người nhận xác nhận đơn giao trực tiếp.

## Cửa hàng đặc biệt
- Owner cầm stack vật phẩm trên tay chính và dùng `/shop add <giá> <tên sản phẩm>`.
- Plugin ký gửi stack đó lên backend. Nếu backend từ chối, vật phẩm được hoàn trả.
- Người chơi đặt hàng tại trang Cửa hàng trên website. Mỗi listing là một stack; khi đặt mua, listing được khóa và tạo đơn NightmareDelivery.
- Người mua thanh toán giá sản phẩm cộng phí giao khi Shipper thực hiện giao. Giá sản phẩm được chuyển cho Owner, tiền công Shipper theo cấu hình.
- Owner quản lý giá và trạng thái listing tại trang Giao hàng trên website. Muốn bổ sung hàng, Owner đưa stack mới lên bằng lệnh `/shop add`.

## Quyền và an toàn
- Người chơi thường có thể nộp đơn nhưng không thể tự cấp quyền.
- Owner duyệt/từ chối/thu hồi tại trang `/delivery/` trên website.
- Backend lưu trạng thái Shipper và kiểm tra trước khi nhận/cập nhật đơn. Tag permission mặc định bị tắt.
- Vật phẩm được serialize trước khi rời inventory. Nếu backend từ chối yêu cầu, plugin hoàn trả item vào inventory hoặc thả tại vị trí người gửi nếu inventory đầy.
- Plugin ghi order ID vào `processed-orders.yml` trước khi chuyển item để ngăn giao lặp sau restart. Nếu server dừng đúng lúc đang giao, Owner cần đối soát đơn đó; không tự chạy lại để tránh nhân đôi item.

## Cấu hình backend
- `PLUGIN_SHARED_KEY`: khóa xác thực plugin/backend, phải giống `backend.plugin-key` trong config.
- `OWNER_USERNAMES`: danh sách username Owner, phân tách bằng dấu phẩy.
- RCON: cần cấu hình nếu muốn backend tự cấp/gỡ permission và prefix LuckPerms khi Owner duyệt/thu hồi.
