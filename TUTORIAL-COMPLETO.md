# Como usar o NetVigia

Por Moises Warlen dos Reis. Vale para a versão 2.2.

1. [Instalar](#instalar)
2. [Primeiro acesso e usuários](#primeiro-acesso-e-usuários)
3. [Cadastrar câmeras](#cadastrar-câmeras)
4. [Gravação](#gravação)
5. [Detecção e linha virtual](#detecção-e-linha-virtual)
6. [Ao vivo](#ao-vivo)
7. [Ver gravações e recortar](#ver-gravações-e-recortar)
8. [Disco](#disco)
9. [Acesso pelo celular](#acesso-pelo-celular)
10. [Avisos](#avisos)
11. [Backup](#backup)

Se algo não funcionar, veja [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Instalar

Rode o `NetVigia-Setup.exe`. Para atualizar, instale por cima: câmeras, usuários e gravações continuam lá.

Deixe marcada a opção de iniciar a gravação ao ligar o PC. Com ela, o NetVigia grava mesmo que o Windows pare na tela de senha. Para o PC ligar sozinho depois de uma queda de luz, ative na BIOS a opção "Restore on AC Power Loss". O nome muda conforme a placa-mãe.

O programa fica perto do relógio. Com o botão direito você abre o painel, vê os logs, reinicia o servidor ou encerra tudo. Fechar o navegador não para a gravação. "Sair" no ícone para.

Os dados ficam em `%LOCALAPPDATA%\NetVigia`. Os vídeos ficam na pasta que você escolher.

## Primeiro acesso e usuários

Abra `http://localhost:8095` e entre com `admin` / `admin`. O sistema só abre depois que você criar uma senha nova. Errar a senha várias vezes bloqueia o login por um tempo.

Para dar acesso a outra pessoa, vá em Configurações > Segurança e crie um usuário:

| Perfil | Pode |
|---|---|
| Administrador | Tudo |
| Operador | Ver, exportar vídeos, tirar fotos e mover câmeras |
| Visualizador | Só ver o ao vivo e as gravações |

## Cadastrar câmeras

Em Configurações > Câmeras, clique em Buscar na Rede. Digite o usuário e a senha da câmera e escolha uma da lista. O endereço do vídeo é preenchido sozinho.

Se ela não aparecer, cadastre na mão: escolha a marca, digite IP, usuário e senha e use o botão que preenche as URLs. Teste a conexão antes de salvar.

- **Yoosee:** ligue a conexão NVR no aplicativo e use a senha criada lá. Costuma funcionar melhor em UDP.
- **Outras marcas:** comece com TCP.
- **URL secundária (SD):** preencha sempre que a câmera tiver. O mosaico e a detecção usam essa imagem, que pesa bem menos.
- **Câmera em H.265 que não abre no navegador:** marque a conversão para H.264. Ela gasta bastante processador, então use só onde precisar.

Vale fixar o IP das câmeras no roteador.

Câmera em outra casa só funciona com as duas redes ligadas por VPN. Não abra a porta RTSP para a internet.

## Gravação

Cada câmera tem o seu modo:

- **Contínua:** grava o dia todo, em blocos de 5 minutos.
- **Por movimento:** grava só quando algo se mexe, com alguns segundos antes e depois.
- **Por horário:** contínua em parte do dia e por movimento no resto.
- **Desativada:** só ao vivo.

No modo por movimento, comece com sensibilidade entre 55 e 75. Se árvore ou sombra dispara gravação à toa, marque essa parte da imagem para ignorar.

## Detecção e linha virtual

A detecção reconhece pessoas, veículos, animais e, se você quiser, rostos cadastrados. Ela roda no próprio PC.

O rosto só é avaliado de perto. De longe, a pessoa aparece apenas como "Pessoa".

Para não receber aviso de todo mundo que passa na rua, desenhe uma linha ou uma área:

1. Edite a câmera com a detecção ligada.
2. Desça até "Linha virtual e áreas de alerta".
3. Marque o começo e o fim da linha, ou os cantos da área. Desenhe no chão, porque conta o ponto onde a pessoa pisa.
4. Salve e passe na frente para testar.

Com algo desenhado, só recebe aviso quem cruza a linha ou entra na área. A gravação não muda.

Deixe pelo menos um passo de espaço entre a linha e o muro.

## Ao vivo

O mosaico pode ter 1, 4 ou 9 espaços. Dois cliques abrem a câmera em tela cheia, já em HD. A roda do mouse dá zoom.

Em Ajustes ficam a qualidade, a ronda automática e a Fluidez. Se a imagem engasga no Wi-Fi, suba a Fluidez: o vídeo atrasa um pouco, mas para de travar.

A etiqueta da câmera mostra WebRTC, que é quase sem atraso, ou HLS, que atrasa alguns segundos. O HLS entra quando o WebRTC não consegue conectar.

Atalhos: `1`, `2` e `3` mudam o mosaico, as setas trocam de câmera, `F` abre o modo monitor, `S` tira foto e `M` liga o som. A tecla `?` mostra todos.

## Ver gravações e recortar

Escolha a câmera e o dia. No calendário, verde é gravação contínua e amarelo é movimento. Clique na linha do tempo para ir direto ao horário.

Para salvar um trecho, marque o início e o fim e baixe o recorte. O limite é de 2 horas por arquivo.

Dá para ver até 4 câmeras no mesmo horário com o modo 2x2. As fotos ficam na outra aba.

## Disco

Em Configurações > Armazenamento, escolha a pasta dos vídeos. Prefira um HD separado do Windows.

- **Retenção:** vídeos com mais de 10 dias são apagados. Dá para mudar.
- **Espaço mínimo livre:** abaixo desse limite, os vídeos mais antigos saem primeiro. Se ainda faltar espaço, a gravação para, para não travar o Windows.

Se o HD de gravação for desconectado, o ao vivo continua e aparece um aviso. Nada é gravado até ele voltar.

## Acesso pelo celular

O PC precisa estar ligado. Existem dois jeitos, os dois sem abrir porta no roteador.

**Tailscale**, o mais indicado. Instale no PC e no celular com a mesma conta e abra o endereço fixo que aparece em Armazenamento. Só entra quem está na sua conta. No site do Tailscale, desative a expiração da chave do PC para o acesso não vencer.

**Cloudflare.** Não precisa de aplicativo, basta o link. No modo gratuito o link muda quando o túnel reinicia, e a imagem atrasa alguns segundos. Para ter link fixo é preciso um domínio. Como o endereço fica aberto na internet, use uma senha forte.

## Avisos

Em Configurações > Notificações:

- **Telegram:** crie um bot com o `@BotFather`, copie o token, descubra o seu Chat ID com o `@userinfobot` e cole os dois.
- **E-mail:** use os dados SMTP do seu provedor. No Gmail, o servidor é `smtp.gmail.com`, porta 587, com uma senha de app.

Os dois têm botão de teste.

## Backup

Em Configurações > Armazenamento, baixe o backup completo. O `.zip` leva câmeras, senhas, usuários, configurações e rostos cadastrados. Os vídeos não vão junto.

Guarde o arquivo fora do disco do Windows e não compartilhe, porque ele dá acesso às suas câmeras. Para voltar, instale o NetVigia e restaure o `.zip` na mesma tela.
