# Nghiệm thu Stipend V4 ngày 20/12/2026

Nhánh `feat/stipend-v4`, nền `75495ae` cùng thay đổi chưa commit. [Bằng chứng đã lọc](live.json) chứa địa chỉ và kết quả giải mã của ví thử. Không công bố tự động.

## Kết quả

Ba reviewer Astra 6.3 persistent riêng biệt đã duyệt từng phần. M-03 qua ba lượt kiểm tra. Hợp đồng Solidity giữ nguyên.

- M-01 yêu cầu đường dẫn journal lưu bền theo seller. Dùng lại cùng đường dẫn sau restart, một writer duy nhất. Harness mô phỏng dùng thư mục tạm theo vòng đời blockchain mô phỏng. Đã kiểm tra restart bằng mock và yêu cầu lặp trên testnet.
- M-03 lưu trạng thái trước khi ví ký và hash trước khi đợi receipt. Giao dịch đang chờ khóa việc tạo mới. Chỉ khôi phục ID từ AllowanceCreated đúng Stipend, owner và RFQ. Tách recovery Seller, kiểm tra lại trạng thái khi dùng tab cũ. Ca Playwright thử sai owner rồi đúng ID và tải lại. Nếu đóng tab khi ví đang ký, kiểm tra activity trước khi nhập hash. Chỉ bỏ yêu cầu chưa có hash nếu chắc chắn chưa gửi. Không xóa dữ liệu trình duyệt giữa chừng.
- SDK cố định thời gian có chuỗi 777 và kiểm tra giá trị JSON nguyên vẹn. Giữ kiểm tra invoice ID, resource và giá công khai.

## Kiểm thử

- `cd contracts && FOUNDRY_PROFILE=unit forge test --offline` đạt 219/219.
- `cd contracts && BSC_TESTNET_FORK_BLOCK=149570000 BNB_SMART_CHAIN_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com forge test --offline --match-contract 'StipendRFQForkTest|StipendForkTest|SpikePayForkTest'` đạt 36/36 cùng một lần, RFQ 13, V3 9 và Spike 14.
- `pnpm test` đạt 423/423 gồm scripts 125, SDK 151, web 105, MCP 42.
- `pnpm --filter @stipend/web exec playwright test e2e/v4-procurement.spec.ts e2e/v4-remediation.spec.ts` với E2E_BASE_URL trỏ đến Next production local đạt 5/5. Tổng 683/683. Ca browser dùng ví giả lập.
- `pnpm build`, `pnpm --filter @stipend/mcp build`, `pnpm --filter @stipend/web build`, `pnpm --filter @stipend/sdk gen:check`, `pnpm typecheck`, `pnpm lint` và `git diff HEAD --check` đạt sau khi sửa lỗi lint. `scan:keys:strict` INCONCLUSIVE, exit 2 do không có khóa triển khai để so sánh.

## Live chain 97

Dùng RFQ đã triển khai, allowance #12 đã thu hồi. Tạo #13 giới hạn 1 lần, tối đa 3 cUSDCMock, bật tripwire, bind. Không thay đổi quyền token operator có trước.

Claude Opus 5.5 headless gọi 7 lượt qua MCP. Harness tạm giới hạn một đơn, ba nhà cung cấp demo local, first price, cửa sổ 75 giây và chờ deadline trước khi settle. Hai lần gọi lấy báo giá chỉ tạo ba giao dịch, mỗi seller một. Đây là test retry khi đã xác nhận, không ngắt tiến trình signer thật. Nonce delta trong JSON theo thứ tự owner, seller 0, 1, 2 từ block mở đến sau thu hồi.

[Settlement RFQ #5](https://testnet.bscscan.com/tx/0x361ae9e263d457c79597ef538ce88ddf7d8e06927a5f67ee1a566c1b60c04acb). Owner giải mã escrow 2,40 và seller thắng giải mã payout 2,40 cUSDCMock. Claude nhận báo cáo demo. Kiểm tra riêng qua client ký EIP-712 và Next.js production local cho cùng RFQ, buyer nhận đúng nội dung, ví seller khác bị từ chối 403. Backend dùng memory, cần KV dùng chung trước khi chạy nhiều instance. API tin vào chữ ký seller, kiểm chứng số tiền ở phiên seller riêng.

[Thu hồi #13](https://testnet.bscscan.com/tx/0x80c1703a1aee16c42f1b096ec01cdb1cd567cf91a1a1f326d27141d9b27c9a81) đã đọc lại revoked=true. 9 receipt thành công, phí 0,0005605464 tBNB. RFQ vẫn trỏ tới allowance đã thu hồi. Lượt mới cần allowance mới.

## QA còn lại trước phát hành

1. Chrome với MetaMask thật, xác minh contract, thử từ chối ký, reload lúc pending và đối soát bằng Check on chain.
2. Đổi ví buyer/seller, kiểm tra quyền nhận báo cáo và xóa nội dung riêng khi đổi ví.
3. Kiểm tra lưu bền trên nhiều instance và scan strict trong môi trường deploy. Không dùng lại allowance #13.
