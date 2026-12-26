# Changelog — NetVigia NVR

## [2.2.0] - 2026-12-25

### Corrigido
- **Quadrados da IA fora do lugar:** a posição vinha de uma foto com alguns segundos de atraso. Agora vem da imagem ao vivo e é sincronizada com o buffer do vídeo.
- **"Não autorizado" falso:** rosto com menos de 40 pixels de largura não é mais julgado; quem já foi reconhecido não perde o nome ao virar o rosto.
- Bicicletas e veículos duvidosos não aparecem nem alertam (a gravação continua sendo acionada).
- Salvar a câmera não gera mais alerta falso de "offline"; mudar só a linha ou o nome não reinicia o vídeo.

### Adicionado
- **Linha virtual e áreas de alerta** por câmera (Editar câmera, com a IA ligada). Com alguma desenhada, só ela gera alerta de pessoa, veículo ou animal; a gravação não muda.
- **Troca obrigatória da senha de fábrica** no primeiro acesso.
- `src/aiTracker.js` e `tests/ai-rules.test.js`.

## [2.1.0] - 2026-12-25

### Corrigido
- **Travadas no ao vivo:** o buffer do WebRTC era de 0,25 ms (unidade errada); agora é de 300 ms por padrão.
- **Troca de player em loop:** com WebRTC bloqueado (ex.: Cloudflare Tunnel) a imagem reiniciava a cada poucos segundos. Agora o HLS fica estável e o WebRTC é testado em segundo plano.
- **SD ignorado com IA ligada:** o mosaico baixava HD de todas as câmeras com IA.
- **Imagem congelada parecendo ao vivo:** agora há aviso e reconexão automática.
- **HD de gravação desconectado derrubava o servidor** e podia apagar o índice das gravações. Agora o ao vivo continua e um alerta é emitido.
- **Limite de tentativas de login** podia ser contornado forjando `X-Forwarded-For`.
- Arquivo que a retenção não consegue apagar continua no índice.
- Varredura de gravações não relê arquivos já finalizados a cada 4 s.

### Adicionado
- Ao vivo: Fluidez (3 níveis), Ronda automática, modo Monitor, zoom digital, atalhos de teclado e medidas reais de FPS, buffer e perda.
- PTZ: segurar para mover, velocidade e posições salvas.
- IA analisa a imagem SD (muito menos CPU), com volta automática ao HD se o SD falhar; opção em Configurações → Armazenamento.
- Visual: ícones novos, botão Ajustes, sem canais vazios e sem menu repetido.
- `tests/stability.test.js`.

## [2.0.0] - 2026-12-11

- Ao vivo por WebRTC com MediaMTX; o HLS fica de reserva.
- Gravações com calendário, troca de blocos sem pausa, 4 câmeras juntas e aba de fotos.
- Movimento com áreas, horários e segundos antes do evento.
- Fotos automáticas, PTZ e tela de saúde do sistema.
- Avisos por Telegram e e-mail.
- Usuários com permissões e senhas das câmeras criptografadas.
- O Cloudflare não inicia enquanto a senha for `admin`.
- Clipes de movimento recuperados depois de uma queda de energia.

## [1.0.0]

- Ao vivo por HLS, gravação contínua e por movimento, busca ONVIF, recorte em MP4, limpeza por dias e espaço, Cloudflare e instalador.
