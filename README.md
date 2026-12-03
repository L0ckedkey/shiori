# Shiori

Catatan bacaan pribadi yang di-host sendiri. Dipakai sebagai PWA di iPad, dengan server sync kecil di exia.

- **Offline-first**: semua data disimpan dulu di iPad (IndexedDB). Server cuma jadi salinan untuk sync dan backup, jadi app tetap jalan walaupun exia mati.
- **Server**: Node 22 + SQLite bawaan (`node:sqlite`), tanpa dependency npm.
- **Fitur**: rak buku, status baca, progres halaman, timer baca (sesi tetap tersimpan walaupun app ditutup), catatan/kutipan, scan ISBN, cari buku pakai judul, statistik tahunan + target, ekspor/impor JSON.
- **PDF**: upload atau seret PDF untuk jadi buku baru (judul, jumlah halaman, dan cover diambil otomatis), lalu baca langsung di Shiori. Halaman terakhir dan lama membaca tercatat otomatis.

## Deploy di exia

```bash
# salin folder ini ke server, lalu:
cd rak
cp .env.example .env
openssl rand -hex 24          # tempel hasilnya ke RAK_TOKEN di .env
mkdir -p data && sudo chown 1000:1000 data   # container jalan sebagai user "node" (uid 1000)
docker compose up -d --build
```

Port di host diatur lewat `RAK_PORT` di `.env` (default 8090). Jangan pakai nama `PORT`, karena itu port di dalam container.

Cek: `curl -H "Authorization: Bearer <token>" localhost:<RAK_PORT>/api/ping`, hasilnya harus `{"ok":true,...}`.

### Cloudflare Tunnel

Tambahkan hostname baru, misalnya `rak.hansprojects.com`, yang mengarah ke `http://localhost:<RAK_PORT>` (atau `http://rak:8080` kalau `cloudflared` jalan di network Docker yang sama).

PWA wajib pakai HTTPS. Tunnel sudah otomatis menyediakan itu.

Jangan pasang Cloudflare Access di depannya. Halaman login Access bisa mengganggu request sync dan service worker. Endpoint `/api` sudah diproteksi token, dan file statis isinya cuma kode app.

## Auto-deploy (push ke GitHub, otomatis jalan di exia)

Pakai GitHub Actions dengan **self-hosted runner** di exia. Runner menghubungi GitHub dari dalam (outbound), jadi tidak perlu buka port atau mengatur webhook. Workflow-nya ada di `.github/workflows/deploy.yml`.

Setup sekali di exia:

```bash
# 1. user runner harus boleh pakai docker (logout/login setelah ini)
sudo usermod -aG docker $USER

# 2. pasang runner: buka repo di GitHub → Settings → Actions → Runners → New self-hosted runner → Linux,
#    jalankan perintah download dari halaman itu, lalu saat config tambahkan label "exia":
./config.sh --url https://github.com/<user>/<repo> --token <token-dari-halaman-itu> --labels exia --unattended
sudo ./svc.sh install && sudo ./svc.sh start   # jalan otomatis sebagai service

# 3. folder app: default /home/hans/shiori (ubah APP_DIR di deploy.yml kalau beda).
#    Isinya cukup .env dan folder data, kodenya diambil otomatis saat deploy.
mkdir -p ~/shiori/data && sudo chown 1000:1000 ~/shiori/data
nano ~/shiori/.env    # isi RAK_TOKEN dan RAK_PORT
```

Setelah itu, setiap `git push` ke `main` otomatis menjalankan deploy. Progres dan log-nya bisa dilihat di tab **Actions**. Deploy juga bisa dijalankan manual dari tab itu (*Run workflow*).

Pengaman bawaan: deploy otomatis dibatalkan kalau `.env` atau `data/` ikut ter-commit, supaya file di server tidak tertimpa. Kedua path itu sudah ada di `.gitignore`.

Catatan: self-hosted runner sebaiknya dipakai di **repo private**. Di repo publik, orang lain berpotensi menjalankan kode di server kamu lewat pull request.

## Pasang di iPad

1. Buka `https://rak.hansprojects.com` di **Safari**.
2. Tekan Share, lalu pilih **Add to Home Screen**. Pastikan opsi *Open as Web App* aktif.
3. Buka Shiori dari home screen, tekan ⚙︎, lalu isi **Token**. Kolom Alamat boleh dikosongkan kalau app dibuka dari domain server itu sendiri.
4. Tekan **Sync Sekarang**.

Untuk scan barcode, izinkan akses kamera saat diminta.

## PDF

- **Menambah**: tekan + lalu ikon upload, atau seret file PDF ke jendela app. Di iPad, seret dari app Files yang dibuka berdampingan (Split View / Slide Over). Kalau PDF diseret saat detail buku sedang terbuka, file-nya dilampirkan ke buku itu.
- **Membaca**: tekan **Baca PDF**. Reader membuka halaman terakhir yang dibaca, dan saat ditutup, halaman serta lama membaca tersimpan sebagai sesi. Waktu baru dihitung kalau lebih dari 30 detik, dan hanya saat app terlihat di layar.
- **Penyimpanan**: PDF disimpan di `data/files/` di server. Perangkat yang meng-upload menyimpan salinannya sendiri, sedangkan perangkat lain membaca langsung dari server per bagian (tidak perlu unduh penuh). Di tab Info ada tombol **Simpan offline** dan **Hapus dari perangkat ini**.
- **Batas ukuran**: Cloudflare (paket gratis) menolak upload di atas **100 MB** per file. PDF sebesar itu tetap bisa dibaca di perangkat yang meng-upload-nya. Supaya masuk ke server, upload lewat jaringan lokal (`http://<ip-exia>:<RAK_PORT>`) atau kecilkan dulu ukuran PDF-nya. Batas di server sendiri diatur lewat `MAX_PDF_MB` (default 500).
- PDF tidak ikut dalam ekspor JSON. Untuk backup PDF, salin folder `data/files/`.

## Cara kerja sync

- Tiap record (buku, sesi, catatan, pengaturan) punya `updatedAt`. Kalau ada konflik, yang terbaru yang menang.
- Data yang dihapus ditandai sebagai terhapus (soft delete), supaya penghapusan ikut tersinkron ke perangkat lain.
- Cover disimpan sebagai file di `data/covers/` dan dikirim sekali per id.
- Sync berjalan otomatis: saat app dibuka, 1,5 detik setelah ada perubahan, tiap 60 detik, dan saat koneksi kembali. Kalau sync gagal, muncul titik merah di ikon ⚙︎.

## Backup

Yang perlu disalin cuma folder `data/` (`rak.db`, `covers/`, `files/`). Nama `rak.db`, `RAK_TOKEN`, dan `RAK_PORT` sengaja tidak diganti supaya data dan konfigurasi lama tetap jalan.

Selain itu, ada **Ekspor cadangan** di Pengaturan. Hasilnya satu file JSON berisi semua data plus cover, dan bisa disimpan ke Files.

## Struktur

```
server/server.js    API: /api/sync, /api/covers/:id, /api/files/:id, /api/lookup, /api/cover-proxy, /api/ping
public/             PWA (tanpa build step): index.html, css/, js/, sw.js, manifest
public/vendor/      ZXing (MIT) untuk scan barcode, PDF.js 4.10 (Apache-2.0) untuk PDF
```

## Catatan

- Data buku diambil dari Google Books dan Open Library. Buku terbitan Indonesia kadang datanya tidak lengkap, jadi tinggal dilengkapi manual.
- Barcode majalah biasanya diawali 977 (ISSN), bukan ISBN. Majalah ditambahkan lewat **Isi Manual**, lalu cover-nya difoto pakai *Tambah Cover*.
- Fitur yang belum ada: EPUB, rating, impor dari Bookmory.
