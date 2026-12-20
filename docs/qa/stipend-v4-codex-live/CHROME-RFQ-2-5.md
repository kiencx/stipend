# Stipend V4 · Chrome và MetaMask · 20/12/2026

Bản production local tại 127.0.0.1 cổng 32197, BSC Testnet 97. [Hợp đồng RFQ](https://testnet.bscscan.com/address/0x6A75dc53055D7f1C849B537d81859911Fa16530f) do C triển khai ở [lượt trước](CHROME-METAMASK.md). [17 giao dịch RFQ đã đối chiếu](chrome-rfq-2-5.json) gồm địa chỉ ký, hash, block, gas và trạng thái. Các giá dưới đây là dữ liệu thử được nhập hoặc giải mã trong Chrome. Log công khai chỉ chứng minh các bước giao dịch.

## Kết quả quan sát

C tạo allowance #15 với mức 5,00 mỗi lần, 20,00 mỗi ngày và bật tripwire. Gắn vào epoch 2. Không thấy cảnh báo gián đoạn sai trong lúc ký. Ví Observer được cấp 0,001 tBNB từ ví triển khai thử nghiệm bằng script. C chỉ định Observer làm operator RFQ. Các thao tác ứng dụng sử dụng MetaMask, gồm cả chữ ký của operator. Phạm vi này kiểm tra vai trò và quyền của ví operator. Không chạy một mô hình ngoài qua MCP trong phiên Chrome.

| RFQ | Người mở và quyết toán | Giá A / B | Đứng đầu | Escrow | A nhận | B nhận | Gas settle |
|---|---|---|---|---|---|---|---|
| [#2 second-price](https://testnet.bscscan.com/tx/0xe36cdb7b99ac83d52d6c0d007e2e7c9b06652b9cb16d6534f27adc276c2a5f29) | C | 1,70 / 2,40 | A | 2,40 | 2,40 | 0 | 1.830.823 |
| [#4 first-price](https://testnet.bscscan.com/tx/0x1c5cb8bfe3d878e46d5ce77ba917eca0edecead0908898a4c576e3d48946a507) | Observer | 2,80 / 2,40 | B | 2,40 | 0 | 2,40 | 1.830.893 |
| [#5 vượt hạn mức](https://testnet.bscscan.com/tx/0x21d3143a553ecb8b0090d552e5880d95b73ba3f64b0ae6c7f8bdc677de191399) | Observer | 6,00 / 7,00 | A | 0 | 0 | 0 | 1.830.893 |

- RFQ #3 hết thời gian báo giá khi công cụ điều khiển Chrome bị ngắt. Operator hủy phiên 0/2 báo giá. Một yêu cầu mở khác đã quá hạn trong ví bị từ chối trước khi phát. Các RFQ #4 và #5 dùng hai mã đơn khác nhau. Không có giao dịch settle cho #3.
- A giao báo cáo #2 có mã dlv_73a2f2a886565b1c88165ecd. B giao báo cáo #4 có mã dlv_4c969b12bec45d371a486fad. Observer ký RetrieveDelivery và mở được cả hai báo cáo đúng mã. Vai trò này biết danh tính người giao qua biên nhận ngoài chuỗi. Chính sách mặc định khóa lựa chọn second-price và giao diện yêu cầu ví owner để giải mã kết quả. Với hai nhà cung cấp và giá trên sàn, người thắng second-price biết giá đối thủ qua payout.
- Với #5, cả hai ví đều hiển thị ZERO PAYOUT và không được giao hàng trên giao diện. C thấy A đứng đầu và escrow bằng 0. Tổng trong kỳ và lũy kế đều 4,80 cUSDCMock. Bộ đếm ghi ba lần xử lý, bao gồm lần chuyển 0. Tripwire hiển thị TRIPPED · PAYMENTS LOCKED. Không thử thêm giao dịch thứ tư sau khi khóa. Không suy ra nguyên nhân bị chặn từ riêng payout bằng 0.

## Thu hồi

C gỡ operator RFQ. Observer trở về chế độ chỉ đọc, không còn nút mở RFQ hoặc nhận báo cáo. C [thu hồi #15](https://testnet.bscscan.com/tx/0x9d49aaec556a92439682b2d82ed029e2f45c9081ff599bd988095974c8b5533f) và [gỡ quyền token](https://testnet.bscscan.com/tx/0x23f18baea4433a4eefeb3cad3fed7b91b9e1d6e81606ff9362c3752bcea72c97). RPC xác nhận revoked=true, operator RFQ bằng địa chỉ 0 và isOperator(C, Stipend)=false. Đã bỏ kết nối tạm Observer khỏi origin local, giữ A, B, C. Quyền giải mã Zama hiển thị thời hạn 30 ngày, độc lập với quyền chi tiêu.

## Đối chiếu độc lập

Ba reviewer Astra 6.3 persistent riêng biệt đều kết luận PASS cho #2, #4, #5. Với #4, reviewer kiểm tra ACL tại block quyết toán và xác nhận operator không có quyền trên cả bảy handle đã kiểm tra. Các reviewer dựa vào quan sát Chrome đối với giá trị riêng tư và nội dung giao hàng. 105/105 web tests và 5/5 Playwright V4 đều qua. Playwright dùng ví mô phỏng riêng. Không có thay đổi mã ứng dụng trong lượt này. Đã dừng máy chủ local sau kiểm thử, dữ liệu giao báo cáo lưu trong bộ nhớ không được bảo đảm tồn tại sau khi khởi động lại.
