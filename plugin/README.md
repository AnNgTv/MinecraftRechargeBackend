# NightmareDelivery Plugin

Paper 1.20.6 / Java 21. Kết nối Backend Nightmare Delivery.

## Build
Trong thư mục `plugin/`:
```bash
gradle --no-daemon clean build
```
JAR: `plugin/build/libs/NightmareDelivery-0.1.0.jar`

## Cài đặt
1. Cài Vault và một plugin Economy tương thích Vault.
2. Cài JAR vào `plugins/`.
3. Điền URL backend và cùng giá trị `PLUGIN_SHARED_KEY` trong `config.yml`.
4. Cấp quyền `nightmare.delivery.shipper` cho nhóm shipper.
5. Thiết lập `DELIVERY_SHIPPER_USERNAMES` trong backend cho các tài khoản shipper dùng website.

## Lệnh
- `/giaohang <người_nhận> <direct|automatic> [tip]`: ký gửi vật phẩm đang cầm và tạo đơn.
- `/giaohang xacnhan <id>`: người nhận xác nhận đơn giao trực tiếp.
- `/shipper queue`: xem đơn chờ.
- `/shipper nhan <id>`: nhận đơn.
- `/shipper giao <id>`: giao đơn đã nhận.

## Lưu ý an toàn
Vật phẩm được serialize trước khi rời inventory. Nếu backend từ chối yêu cầu, plugin hoàn trả item vào inventory hoặc thả tại vị trí người gửi nếu inventory đầy. Plugin ghi order ID vào file processed-orders trước khi chuyển item để ngăn lệnh giao lặp sau restart. Nếu server dừng đúng lúc đang giao, Owner cần đối soát đơn đó; không tự chạy lại để tránh nhân đôi item.
