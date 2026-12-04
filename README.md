# Cronômetro de Fala

Ferramenta de controle do tempo de fala dos consultores nas reuniões, com fila de fala ("levantar a mão") pelo celular, sem login para os participantes.

- `index.html`: ferramenta do organizador (exige login).
- `fila.html`: tela do participante (abre pelo link ou QR code; sem login).
- `config.js`: endereço do projeto Supabase e chave pública (publishable key).
- `sb.js`: ligação da ferramenta com o banco de dados.
- `vendor/`: bibliotecas usadas (supabase-js 2.120.0 e qrcode-generator 2.0.4, licença MIT).
- `supabase/01-estrutura.sql`: script do banco (tabelas, regras de segurança e funções).

## Segurança

- A chave em `config.js` é a publishable key, feita para ficar no navegador. Nunca coloque aqui a secret key nem a senha do banco.
- Só organizadores com login leem e alteram reuniões, consultores e relatórios.
- Participantes sem login só conseguem ver a sala (título, nomes, quem fala, a fila) e levantar ou baixar a própria mão, e só com o código da sala.
