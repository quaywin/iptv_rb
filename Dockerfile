FROM oven/bun:slim

# Create app directory
WORKDIR /usr/src/app

# Copy package manifest
COPY package.json ./

# Copy app source
COPY . .

# Expose the port the app runs on
EXPOSE 3030

# Start the IPTV server
CMD ["bun", "server.js"]
