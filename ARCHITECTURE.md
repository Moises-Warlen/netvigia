# Arquitetura

```
Câmera (RTSP)
   |
MediaMTX (só neste PC)
   |-- WebRTC --> navegador
   |-- RTSP local --> FFmpeg
                        |-- MP4 em disco
                        |-- HLS (reserva do ao vivo)
                        |-- quadros para movimento e detecção
```

O MediaMTX abre uma conexão por stream com a câmera e reparte para o resto. Isso importa porque muita câmera Wi-Fi não aguenta várias conexões. O vídeo é gravado sem recodificar.

## Arquivos

| Arquivo | Função |
|---|---|
| `server.js` | Rotas HTTP e repasse do WebRTC |
| `src/ffmpegManager.js` | Gravação, movimento, detecção e reconexão |
| `src/mediamtxManager.js` | Inicia e configura o MediaMTX |
| `src/aiAnalyzer.js` | Pessoas, veículos, animais e rostos |
| `src/aiTracker.js` | Acompanha cada pessoa; linha virtual e áreas |
| `src/db.js` | SQLite e migrações |
| `src/auth.js` | Login e permissões |
| `src/cryptoUtils.js` | Criptografia das senhas guardadas |
| `src/retentionWorker.js` | Limpeza do disco |
| `src/notifier.js` | Telegram, e-mail e avisos no painel |
| `src/cameraDiscovery.js`, `src/ptzManager.js` | ONVIF |
| `src/tunnelManager.js`, `src/tailscaleManager.js` | Acesso externo |
| `scripts/NetVigiaLauncher.cs` | Ícone perto do relógio |

## Portas

| Porta | Uso | Aberta na rede |
|---|---|---|
| 8095 TCP | Painel | Sim |
| 8189 TCP e UDP | Vídeo WebRTC | Sim |
| 3702 UDP | Busca ONVIF | Sim |
| 8554, 8889 e 9997 TCP | MediaMTX | Não |

## Segurança

- Senhas de usuário com bcrypt. Senhas de câmera e tokens com AES-256-GCM, usando a chave `.netvigia-key`.
- Limite de tentativas no login. O cabeçalho `X-Forwarded-For` só vale quando vem do próprio PC.
- A senha de fábrica só permite trocar a senha.
- O WebRTC passa pelo servidor e exige login.
