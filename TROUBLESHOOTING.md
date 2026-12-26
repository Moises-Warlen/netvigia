# Problemas comuns

**A imagem engasga.** Em Ajustes, suba a Fluidez. Se só uma câmera engasga, costuma ser sinal fraco de Wi-Fi.

**Aparece HLS em vez de WebRTC.** Na rede de casa, confira se a porta 8189 (TCP e UDP) está liberada no firewall e se o MediaMTX está pronto em Configurações > Saúde. Pelo Cloudflare isso é normal. Fora de casa, o Tailscale costuma manter o WebRTC.

**Câmera offline.** Veja se ela está ligada e se o IP mudou. Teste trocar entre TCP e UDP. Na Yoosee, a senha é a da conexão NVR, e não a da conta do aplicativo.

**Online, mas sem imagem.** Provavelmente é H.265. Mude a câmera para H.264 ou marque a conversão no cadastro.

**Não grava.** Verifique o espaço em disco e se a pasta dos vídeos está acessível. No modo por movimento, confira o horário, as áreas ignoradas e a sensibilidade.

**A gravação recente não aparece.** No modo contínuo, o bloco pode levar até 5 minutos para fechar.

**A linha virtual não avisa.** Desenhe no chão, longe de paredes, e confira se a detecção está ligada. O aviso do Telegram precisa estar configurado e testado.

**Os botões de mover a câmera não aparecem.** Só aparecem quando a câmera informa por ONVIF que tem motor.

**As senhas das câmeras sumiram depois de trocar de PC.** Faltou copiar a `.netvigia-key` junto com o banco. Copie a chave ou digite as senhas de novo.

**A tela ficou estranha depois de atualizar.** Aperte Ctrl+F5.

Os logs ficam em `%LOCALAPPDATA%\NetVigia\logs`. Dá para abrir a pasta pelo ícone perto do relógio.
