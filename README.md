# PDF Toolkit — local edition

Merge, page numbers, compress, extract, PDF ↔ image **and scanning straight from a network printer by IP address**. Everything runs on your own computer; no files are uploaded anywhere.

## Run it

1. Install **Node.js 18 or newer** from https://nodejs.org (one time).
2. Open a terminal **in this folder** and run:

   ```
   node server.js
   ```
   (Windows: open this folder in Explorer, click the address bar, type `cmd`, press Enter, then run the command.)
3. Open **http://localhost:8787** in your browser.

Stop it with `Ctrl+C`. To use another port: `node server.js --port 9000`.

## Scan from a printer

1. Open the **Scan** tab, type the printer's IP address (see its network settings screen or a printed configuration page) and press **Connect**.
2. Choose flatbed or feeder, colour, resolution and paper size, then **Scan**.
   - Flatbed: one sheet per scan; pages add up in the tray.
   - Feeder: the whole stack in one go (double-sided if your printer supports it).
3. Rotate, reorder or delete pages, pick the PDF page size, then **download** the PDF or send it straight to **Merge & edit** (delete pages, page numbers), **Compress**, **Extract** or **PDF → Image**.

### Does my printer work?

It must support **AirScan / eSCL**, which almost all network printers and all-in-ones from roughly the last eight years do (HP, Canon, Epson, Brother, Xerox, Ricoh, Lexmark, Samsung…). Quick check: open
`http://<printer-ip>/eSCL/ScannerCapabilities` in a browser. If you see XML, it will work. If you get "not found", the printer may only offer another protocol; in that case scan with the manufacturer's app and drop the files into the other tabs.

Your computer must be on the **same network** as the printer (not a guest Wi-Fi with "client isolation", not a different VLAN).

### Troubleshooting

| You see | Try |
|---|---|
| "no response (timed out)" | Wrong IP, printer asleep/off, different network, or a firewall. Check that `ping <ip>` works. |
| "connection refused" on every port | The printer doesn't serve eSCL on 80/443/8080/8443. Look up its port and enter it under **Advanced**. |
| "HTTP 404" | The eSCL path differs. Check the printer's AirScan/Mopria documentation and set it under **Advanced → eSCL path**. |
| "scanner is busy, or the feeder is empty" | Wait a moment, load paper, press **↻ Status**. |
| "scanner rejected these settings" | Try a lower resolution, another colour mode, or paper size **Full area**. |
| Pages come out sideways | Rotate them in the tray before building the PDF. |
| Very slow at 600 DPI | Normal for colour. 200–300 DPI is enough for documents. |

## Safety

- The helper listens on `127.0.0.1` only and refuses requests that come from other web sites.
- It only connects to **private-network addresses** (192.168.x.x, 10.x.x.x, 172.16–31.x.x, 169.254.x.x, 100.64–127.x.x). It cannot be used to reach the internet.
- Printers use self-signed HTTPS certificates, so the helper accepts them, but only for the address you typed.

## Try it without a printer

```
node extras/mock-scanner.js            (pretend scanner on port 9100)
node server.js --allow-loopback        (in a second terminal)
```
In the Scan tab connect to `127.0.0.1`, **Advanced → Port 9100**.

## What's in this folder

| | |
|---|---|
| `server.js` | The helper: serves the app and talks to the printer. No dependencies. |
| `public/` | The app (`app.js`) and the PDF libraries (`vendor/`), so it works offline. |
| `extras/mock-scanner.js` | A fake scanner for testing. |

## License

This project is licensed under the [MIT License](LICENSE).

Third-party libraries bundled in `public/vendor/` and compiled into `public/app.js` retain their own licenses (see [public/vendor/LICENSES.txt](public/vendor/LICENSES.txt) — `pdf-lib` and React are MIT; `pdf.js` is Apache 2.0).
