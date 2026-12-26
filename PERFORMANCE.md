# Desempenho

Medido na versão 2.0 em um i5-3470 (4 núcleos) com 20 GB de memória e Windows 64 bits.

Só havia uma câmera Wi-Fi real, em 2304x1296 a 15 fps. Os testes com mais câmeras usaram vídeos simulados no próprio PC. Eles mostram a carga do computador, mas não a do Wi-Fi.

## Câmera real

- Processador: 33,7% com gravação e WebRTC (9,8% antes de começar)
- Resposta do WebRTC: 379 ms

## Gravação contínua, 720p a 15 fps

| Câmeras | Processador | FFmpeg | MediaMTX |
|---:|---:|---:|---:|
| 1 | 31,2% | 161 MB | 44 MB |
| 2 | 42,9% | 180 MB | 45 MB |
| 4 | 46,1% | 218 MB | 46 MB |
| 8 | 44,9% | 291 MB | 49 MB |

## Movimento: analisando HD ou SD

| Câmeras | HD | SD |
|---:|---:|---:|
| 1 | 44,4% | 29,5% |
| 2 | 69,9% | 31,9% |
| 4 | 27,1% | 25,0% |
| 8 | 38,5% | 42,5% |

As medições foram curtas, de 5 a 8 segundos, com outros programas abertos. Por isso os números oscilam e nem sempre sobem com o número de câmeras.

## Na prática

- Cadastre a URL secundária (SD) das câmeras.
- Evite a conversão de H.265 em várias câmeras ao mesmo tempo. Ela ocupa todos os núcleos.
