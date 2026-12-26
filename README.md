# NetVigia NVR

Gravador de câmeras IP para Windows 10 e 11. Roda no próprio PC, grava em MP4 e é acessado pelo navegador, no computador ou no celular. Suporta até 8 câmeras.

Desenvolvido por Moises Warlen dos Reis.

## O que faz

- Encontra câmeras na rede por ONVIF e tem modelos de URL RTSP para Intelbras, Hikvision, Dahua, Tapo, EZVIZ, Reolink e Yoosee
- Ao vivo por WebRTC, com HLS de reserva; SD no mosaico e HD em tela cheia
- Gravação contínua, por movimento ou por horário
- Detecção de pessoas, veículos, animais e rostos cadastrados
- Linha virtual e áreas de alerta desenhadas na imagem
- Avisos por Telegram e e-mail
- Linha do tempo de 24 horas, recorte de trechos e fotos
- Limpeza automática por idade e por espaço em disco
- Usuários com permissões, backup completo e acesso externo por Tailscale ou Cloudflare

## Telas

As cenas são desenhos de câmeras simuladas. Nenhuma pessoa ou local real aparece nas imagens.

**Ao vivo**

![Tela ao vivo com quatro câmeras simuladas](docs/img/ao-vivo.png)

**Gravações**

![Tela de gravações com calendário e blocos gravados](docs/img/gravacoes.png)

**Saúde do sistema**

![Tela com uso de CPU, memória e estado de cada câmera](docs/img/saude-do-sistema.png)

## Rodar

Precisa de Node.js 22.

```powershell
npm install
npm start
```

Coloque em `bin/`:

- `mediamtx.exe` (v1.22.1)
- `ffmpeg.exe` e `ffprobe.exe`, com as DLLs se for a versão shared. Também funciona com `winget install Gyan.FFmpeg`

Abra `http://localhost:8095`. O primeiro acesso é `admin` / `admin`, e o sistema pede uma senha nova.

## Testes

```powershell
npm test
```

## Gerar o instalador

Com o Inno Setup 6 instalado e `node.exe` e `cloudflared.exe` disponíveis, rode `scripts/build-installer.ps1`. Os caminhos ficam em `scripts/NetVigiaInstaller.iss`.

## Pastas

| Pasta | Conteúdo |
|---|---|
| `src/` | Servidor: gravação, câmeras, detecção, alertas, usuários |
| `public/` | Telas |
| `models/` | Modelos de detecção |
| `scripts/` | Instalador, atalho da bandeja e serviço do Windows |
| `tests/` | Testes automatizados |

Mais detalhes em [TUTORIAL-COMPLETO.md](TUTORIAL-COMPLETO.md), [INSTALLATION.md](INSTALLATION.md) e [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

Banco de dados, chaves, gravações e fotos não devem ser enviados ao repositório. O `.gitignore` já bloqueia esses arquivos.

## Licença

Copyright (C) 2026 Moises Warlen dos Reis.

O NetVigia é gratuito e de código aberto, sob a licença [AGPL-3.0](LICENSE). Qualquer pessoa pode usar, estudar e modificar. Quem distribuir uma versão, ou oferecer uma versão modificada pela rede, precisa disponibilizar o código sob a mesma licença.

Os modelos de detecção são de terceiros:

| Modelo | Uso | Licença |
|---|---|---|
| [YOLOv8n](https://github.com/ultralytics/ultralytics), da Ultralytics | Pessoas, veículos e animais | AGPL-3.0 |
| [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet), do OpenCV Zoo | Localizar rostos | [MIT](models/ai/yunet-LICENSE.txt) |
| [SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface), do OpenCV Zoo | Reconhecer rostos cadastrados | [Apache-2.0](models/ai/sface-LICENSE.txt) |
