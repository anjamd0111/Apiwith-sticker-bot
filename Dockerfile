FROM node:20-alpine

# Create working directory
WORKDIR /app

# git is needed because @whiskeysockets/baileys pulls its "libsignal"
# dependency directly from a GitHub git URL — npm shells out to `git` to
# clone it, and alpine's base image doesn't ship git by default (that's
# what caused "npm error syscall spawn git / enoent"). python3/make/g++
# are included too since several deps (sharp, etc.) may need to build
# native addons.
RUN apk add --no-cache git python3 make g++

# Install dependencies first (better cache)
COPY package*.json ./
RUN npm install --only=production

# Copy all bot files
COPY . .

# Expose your bot port (if any)
EXPOSE 3000

# Start the bot
CMD ["npm", "start"]
