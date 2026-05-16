# VoxelCraft (Minecraft-like) - Three.js

## Chạy trực tiếp trên trình duyệt
### Cách 1 (khuyến nghị): dùng local web server để tránh lỗi CORS khi import từ unpkg
Mở PowerShell tại thư mục project (ví dụ: `c:/hsgtinthcs`), chạy một trong các lệnh sau:

**Node.js (nếu có):**
```powershell
npx serve -s voxel-game -l 5500
```

Sau đó mở:
- http://localhost:5500

### Cách 2: mở file trực tiếp (thường sẽ lỗi do module import)
- Mở `voxel-game/index.html` bằng trình duyệt (có thể bị chặn do import module).

## Điều khiển
- Chuột: nhìn (mouse look)
- Click chuột vào canvas: bật pointer lock
- WASD: di chuyển
- Space: nhảy
- LMB: phá block
- RMB: đặt block
- Tab: mở/đóng Inventory (hotbar 1–9)
- Esc: mở/đóng Settings
