# Backup e restauração

O jeito mais simples é pelo painel: Configurações > Armazenamento > Exportar Backup. Veja também o [tutorial](TUTORIAL-COMPLETO.md#backup).

## Copiar na mão

Os dados ficam em `%LOCALAPPDATA%\NetVigia`. Encerre o NetVigia pelo ícone perto do relógio e copie juntos:

- `nvr.db`
- `.netvigia-key`

Sem a chave, as senhas das câmeras guardadas no banco não podem ser lidas.

Com o programa aberto, não copie só o `nvr.db`: parte dos dados pode estar no arquivo `-wal`. Use o backup do painel ou este comando, na pasta do projeto:

```powershell
$dados = "$env:LOCALAPPDATA\NetVigia"
$destino = "D:\backup-netvigia"
New-Item -ItemType Directory -Force $destino | Out-Null
node -e "const D=require('better-sqlite3');const d=new D(process.argv[1],{readonly:true});d.backup(process.argv[2]).then(()=>d.close())" "$dados\nvr.db" "$destino\nvr.db"
Copy-Item "$dados\.netvigia-key" $destino
```

## Voltar

1. Encerre o NetVigia.
2. Apague `nvr.db-wal` e `nvr.db-shm`, se existirem.
3. Copie de volta o `nvr.db` e a `.netvigia-key`.
4. Abra o NetVigia e confira as câmeras.

Vídeos e fotos são arquivos comuns e podem ser copiados à parte.
