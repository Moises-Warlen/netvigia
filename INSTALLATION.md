# Instalação

## Requisitos

- Windows 10 ou 11, 64 bits
- Processador de 4 núcleos e 8 GB de memória
- De preferência, um disco só para os vídeos

## Com o instalador

Rode o `NetVigia-Setup.exe` como administrador. Ele já traz Node.js, FFmpeg, MediaMTX e cloudflared, e libera no firewall as portas 8095, 8189 e 3702.

O programa vai para `C:\Program Files\NetVigia`. Banco, chave e logs ficam em `%LOCALAPPDATA%\NetVigia`.

Depois, siga o [tutorial](TUTORIAL-COMPLETO.md).

## Pelo código

```powershell
npm install
npm start
```

Os executáveis que precisam estar em `bin/` estão no [README](README.md).

## Remover

Use "Adicionar ou remover programas". As gravações e a pasta de dados não são apagadas. Para limpar tudo, apague `%LOCALAPPDATA%\NetVigia` e a pasta dos vídeos.
