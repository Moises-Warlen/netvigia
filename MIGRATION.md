# Atualizar de uma versão antiga

1. Faça um [backup](BACKUP-RESTORE.md).
2. Rode o `NetVigia-Setup.exe` novo por cima do atual.
3. Aperte Ctrl+F5 no navegador.
4. Confira em Configurações > Saúde se as câmeras estão online.

O banco é atualizado sozinho na primeira vez que abre. Nenhum vídeo é apagado ou movido.

## O que muda vindo da 1.x

- As senhas das câmeras passam a ser criptografadas. A chave é criada em `.netvigia-key`, na pasta de dados. Guarde uma cópia dela junto com o banco.
- Os usuários que já existiam viram administradores.
- O ao vivo passa a usar WebRTC. O instalador libera a porta 8189 no firewall.

## A partir da 2.2

Quem ainda usa `admin` / `admin` precisa criar uma senha nova para entrar.
